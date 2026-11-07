import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { hashText, recordSetHash, validateStructuredSource, type PreparedIec } from '../lib/iec/structured';
import { importStructuredIec, parseStructuredImportArgs, type StructuredImportOptions } from '../scripts/public-data/ingest-iec-structured';
import { readIecRecords } from '../lib/iec/read';

const directories: string[] = [];
const versionId = '11111111-1111-4111-8111-111111111111';
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, {recursive: true, force: true}); });
function fixture() {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'iec-structured-test-')); directories.push(directory);
  const sourceFile = path.join(directory, 'source.pdf'); writeFileSync(sourceFile, 'Synthetic source bytes; never a live document.');
  const sourceSha = hashText('Synthetic source bytes; never a live document.');
  const evidenceFile = path.join(directory, 'evidence.json'); writeFileSync(evidenceFile, '{}');
  const records = [1, 2].map(sequence => {
    const values = {province: 'Eastern Cape', municipality: 'EC101 - Example', ward: '21001010', voting_district: '10320017', station_name: `Mobile stop ${sequence}`, address: `Farm ${sequence}`, opens: sequence === 1 ? '07:00:00' : '14:00:00', closes: sequence === 1 ? '14:00:00' : '21:00:00', stop_sequence: sequence, schedule_usable: true};
    const evidence = Object.fromEntries(Object.entries(values).filter(([key]) => !['stop_sequence', 'schedule_usable'].includes(key)).map(([key, value], column) => [key, {kind: 'printed', value, printed_text: value, physical_page: 1, table_row: sequence, column, bbox: [10, 10, 50, 20], word_indices: [column]}]));
    return {record_id: `mobile-10320017-0${sequence}`, source_sha256: sourceSha, physical_page: 1, kind: 'mobile_stop' as const,
      province: values.province, municipality: values.municipality, ward: values.ward, voting_district: values.voting_district, values, evidence, limitations: []};
  });
  const prepared: PreparedIec = {schema_version: 'iec_structured_source_v1', dataset_key: 'test-mobile', dataset_kind: 'mobile_stops',
    source: {path: sourceFile, sha256: sourceSha, pages: 1, url: 'https://example.test/mobile.pdf'},
    input_bindings: [{path: evidenceFile, sha256: hashText('{}')}], review_approval: 'pending', retrieval_eligibility: 'blocked', records};
  const file = path.join(directory, 'prepared.json');
  const save = () => { const bytes = JSON.stringify(prepared); writeFileSync(file, bytes); return hashText(bytes); };
  const expectedSha256 = save();
  const receipt = {review_approval: 'approved', prepared_sha256: expectedSha256, source_sha256: sourceSha, record_count: 2,
    record_set_sha256: recordSetHash(validateStructuredSource(prepared).records), reviewed_by: 'Independent reviewer', reviewed_at: '2026-10-10T00:00:00Z'};
  const receiptPath = path.join(directory, 'receipt.json');
  const saveReceipt = () => writeFileSync(receiptPath, JSON.stringify(receipt)); saveReceipt();
  return {prepared, file, expectedSha256, receipt, receiptPath, sourceFile, evidenceFile, save, saveReceipt};
}
function stagingClient(damage?: 'missing' | 'changed' | 'descriptor' | 'reordered_descriptor') {
  let descriptor: Record<string, unknown> = {}; let status = 'staging';
  const stored = new Map<string, string>();
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'stage_iec_source_records') {
      for (const text of args.p_records as string[]) { const body = JSON.parse(text); stored.set(body.record_id, text); }
    }
    if (name === 'publish_iec_source_version') status = 'published';
    return {data: null, error: null};
  });
  const from = (table: string) => {
    let cursor = ''; let max = 500;
    const query = {
      upsert: async (data: Record<string, unknown>) => {descriptor = data; return {data: null, error: null};},
      select: () => query, eq: () => query, order: () => query,
      gt: (_key: string, value: string) => {cursor = value; return query;},
      limit: (value: number) => {max = value; return query;},
      single: async () => ({data: {...descriptor, id: versionId, status,
        ...(damage === 'descriptor' ? {descriptor: {...(descriptor.descriptor as Record<string, unknown>), source_url_provenance: {relationship: 'related_publisher_edition', linked_sha256: 'e'.repeat(64), note: 'Unexpected previously stored metadata'}}} : {}),
        ...(damage === 'reordered_descriptor' ? {descriptor: Object.fromEntries(Object.entries(descriptor.descriptor as Record<string, unknown>).reverse())} : {}),
      }, error: null}),
      then: (resolve: (value: unknown) => unknown) => {
        let rows = [...stored.entries()].sort(([a], [b]) => a.localeCompare(b)).filter(([id]) => id > cursor);
        if (damage === 'missing') rows = rows.filter(([id]) => id.endsWith('01'));
        const data = rows.slice(0, max).map(([record_id, original]) => {
          const record_text = damage === 'changed' ? original.replace('Farm 1', 'Forged Farm') : original;
          return {record_id, record_text, record_sha256: hashText(record_text)};
        });
        return Promise.resolve({data: table === 'iec_source_records' ? data : [], error: null}).then(resolve);
      },
    };
    return query;
  };
  return {db: {from, rpc} as unknown as SupabaseClient, rpc, stored, descriptor: () => descriptor};
}

describe('structured source semantics and receipt boundary', () => {
  it('verifies pending preparations offline without credentials', async () => {
    const f = fixture(); const load = vi.fn();
    expect(await importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, mode: 'verify'}, load)).toMatchObject({status: 'verified_pending_review', records: 2});
    expect(load).not.toHaveBeenCalled();
  });
  it.each(['stage', 'publish'] as const)('refuses %s without an independent receipt before credentials', async mode => {
    const f = fixture(); const load = vi.fn();
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, mode}, load)).rejects.toThrow('REVIEW_RECEIPT_REQUIRED');
    expect(load).not.toHaveBeenCalled();
  });
  it('rejects a pending receipt before loading credentials', async () => {
    const f = fixture(); f.receipt.review_approval = 'pending'; f.saveReceipt(); const load = vi.fn();
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'stage'}, load)).rejects.toThrow();
    expect(load).not.toHaveBeenCalled();
  });
  it('refuses a re-pinned source with a stale review receipt before credentials', async () => {
    const f = fixture(); f.receipt.record_count = 3; f.saveReceipt(); const load = vi.fn();
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'publish'}, load)).rejects.toThrow('REVIEW_RECEIPT_MISMATCH');
    expect(load).not.toHaveBeenCalled();
  });
  it.each(['sourceFile', 'evidenceFile'] as const)('refuses changed %s bytes before credentials', async key => {
    const f = fixture(); writeFileSync(f[key], 'Changed bytes'); const load = vi.fn();
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, mode: 'verify'}, load)).rejects.toThrow('INPUT_BINDING_CHANGED');
    expect(load).not.toHaveBeenCalled();
  });
  it('rejects a prepared hash mismatch before source parsing or credentials', async () => {
    const f = fixture(); const load = vi.fn();
    await expect(importStructuredIec({file: f.file, expectedSha256: '0'.repeat(64), mode: 'publish'}, load)).rejects.toThrow('PREPARED_HASH_MISMATCH');
    expect(load).not.toHaveBeenCalled();
  });
  it.each(['station_name', 'address', 'opens'] as const)('rejects missing required %s', key => {
    const f = fixture(); delete f.prepared.records[0].values[key];
    expect(() => validateStructuredSource(f.prepared)).toThrow();
  });
  it('rejects a missing source evidence field', () => {
    const f = fixture(); delete f.prepared.records[0].evidence.address;
    expect(() => validateStructuredSource(f.prepared)).toThrow();
  });
  it.each(['province', 'station_name', 'opens'] as const)('rejects changed %s with unchanged printed evidence', key => {
    const f = fixture(); f.prepared.records[0].values[key] = key === 'opens' ? '08:00:00' : 'Forged value';
    expect(() => validateStructuredSource(f.prepared)).toThrow();
  });
  it('rejects reversed times represented as a usable schedule', () => {
    const f = fixture(); const record = f.prepared.records[0];
    for (const [key, value] of [['opens', '21:00:00'], ['closes', '07:00:00']]) {
      record.values[key] = value;
      const cell = record.evidence[key];
      if (cell && typeof cell === 'object' && !Array.isArray(cell)) {cell.value = value; cell.printed_text = value;}
    }
    expect(() => validateStructuredSource(f.prepared)).toThrow('INVALID_MOBILE_SCHEDULE');
  });
  it.each(['duplicate', 'foreign_hash', 'wrong_page'] as const)('rejects %s source identity', mutation => {
    const f = fixture();
    if (mutation === 'duplicate') f.prepared.records[1].record_id = f.prepared.records[0].record_id;
    if (mutation === 'foreign_hash') f.prepared.records[0].source_sha256 = '0'.repeat(64);
    if (mutation === 'wrong_page') f.prepared.records[0].physical_page = 2;
    expect(() => validateStructuredSource(f.prepared)).toThrow('INVALID_SOURCE_RECORD_BINDING');
  });
});

describe('persisted structured record acceptance', () => {
  it('publishes only after every persisted byte and hash matches', async () => {
    const f = fixture(); const db = stagingClient();
    const result = await importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'publish'}, async () => db.db);
    expect(result).toMatchObject({status: 'published', records: 2});
    expect(db.stored.size).toBe(2);
    expect(db.rpc.mock.calls.map(([name]) => name)).toEqual(['stage_iec_source_records', 'publish_iec_source_version']);
  });
  it.each(['missing', 'changed'] as const)('never publishes %s persisted records even when their own hashes match', async damage => {
    const f = fixture(); const db = stagingClient(damage);
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'publish'}, async () => db.db)).rejects.toThrow(damage === 'missing' ? 'IEC_PERSISTED_COUNT_MISMATCH' : 'IEC_PERSISTED_RECORD_MISMATCH');
    expect(db.rpc.mock.calls.some(([name]) => name === 'publish_iec_source_version')).toBe(false);
  });
});

describe('published edition readers', () => {
  function reader(f: ReturnType<typeof fixture>, published = true) {
    const operations: unknown[][] = [];
    const db = {from: (table: string) => {
      operations.push(['from', table]);
      const q = {
        select: (v: string) => {operations.push(['select', v]); return q;},
        eq: (k: string, v: string) => {operations.push(['eq', k, v]); return q;},
        gt: (k: string, v: string) => {operations.push(['gt', k, v]); return q;},
        order: (v: string) => {operations.push(['order', v]); return q;},
        limit: (v: number) => {operations.push(['limit', v]); return q;},
        maybeSingle: async () => ({data: published ? {id: versionId, source_sha256: f.prepared.source.sha256, source_pages: 1, source_url_provenance: f.prepared.source.url_provenance ?? null} : null, error: null}),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve({data: f.prepared.records.map(body => ({record_id: body.record_id, body})), error: null}).then(resolve),
      }; return q;
    }} as unknown as SupabaseClient;
    return {db, operations};
  }
  it('requires an explicit published version and uses a stable cursor with exact filters', async () => {
    const f = fixture(); const r = reader(f);
    const result = await readIecRecords(r.db, {version: versionId, limit: 1, after: 'mobile-00000000-00', voting_district: '10320017'});
    expect(r.operations).toContainEqual(['eq', 'id', versionId]);
    expect(r.operations).toContainEqual(['eq', 'status', 'published']);
    expect(r.operations).toContainEqual(['eq', 'version_id', versionId]);
    expect(r.operations).toContainEqual(['eq', 'body->>voting_district', '10320017']);
    expect(r.operations).toContainEqual(['gt', 'record_id', 'mobile-00000000-00']);
    expect(r.operations).toContainEqual(['order', 'record_id']); expect(r.operations).toContainEqual(['limit', 2]);
    expect(result?.records).toHaveLength(1); expect(result?.next_cursor).toBe(f.prepared.records[0].record_id);
  });
  it('exposes only the linked-edition provenance projection without private descriptor fields', async () => {
    const f = fixture(); f.prepared.source.url_provenance = {relationship: 'related_publisher_edition', linked_sha256: 'e'.repeat(64), note: 'The linked publisher edition has different bytes.'};
    const r = reader(f); const result = await readIecRecords(r.db, {version: versionId});
    const selections = r.operations.filter(op => op[0] === 'select').map(op => String(op[1]));
    expect(selections[0]).toContain('source_url_provenance:descriptor->source_url_provenance');
    expect(selections[0].split(',')).not.toContain('descriptor');
    expect(result?.source.source_url_provenance).toEqual(f.prepared.source.url_provenance);
    expect(result?.source).not.toHaveProperty('input_bindings');
    expect(result?.source).not.toHaveProperty('review');
  });
  it('does not query records for an unpublished or unknown edition', async () => {
    const r = reader(fixture(), false); expect(await readIecRecords(r.db, {version: versionId})).toBeNull();
    expect(r.operations).not.toContainEqual(['from', 'iec_source_records']);
  });
  it('rejects missing edition and arbitrary query fields before database access', async () => {
    const r = reader(fixture());
    await expect(readIecRecords(r.db, {})).rejects.toThrow();
    await expect(readIecRecords(r.db, {version: versionId, status: 'staging'})).rejects.toThrow();
    expect(r.operations).toEqual([]);
  });
  it('rejects a record bound to another source edition', async () => {
    const f = fixture(); const r = reader(f); f.prepared.records[0].source_sha256 = '0'.repeat(64);
    await expect(readIecRecords(r.db, {version: versionId})).rejects.toThrow('IEC_RECORD_SOURCE_MISMATCH');
  });
});


describe('structured record-set ordering', () => {
  it('matches explicit SQL record-id ordering when one ID is a prefix of others', () => {
    const template = fixture().prepared.records[0];
    const records = ['row-10', 'row-1', 'row-1-a'].map(record_id => ({...template, record_id}));
    const entries = new Map(records.map(record => [record.record_id, `${record.record_id}:${hashText(JSON.stringify(record))}`]));
    const expected = hashText([entries.get('row-1'), entries.get('row-1-a'), entries.get('row-10')].join('\n'));
    expect(recordSetHash(records)).toBe(expected);
    expect(recordSetHash([...records].reverse())).toBe(expected);
    expect(records.map(record => record.record_id)).toEqual(['row-10', 'row-1', 'row-1-a']);
    // Sorting the delimited ID/hash lines moves the shortest ID after its
    // extensions because ':' sorts after both '-' and '0'.
    expect(hashText([...entries.values()].sort().join('\n'))).not.toBe(expected);
  });
});


describe('unlabelled source table columns', () => {
  function tableFixture() {
    const f = fixture(); f.prepared.dataset_kind = 'report_observations';
    const cell = {id: 't11-r01-c00', row: 1, column: 0, text: 'Enrolled'};
    const field = {column: 0, column_path: [] as string[], value: 'Enrolled', source_cell: cell.id, value_status: 'printed'};
    const row = {table_id: 11, title: 'Training statistics by module', row: 1, row_label: 'Enrolled', fields: [field]};
    f.prepared.records = [{record_id: 'table-11-row-1', source_sha256: f.prepared.source.sha256, physical_page: 1, kind: 'table_row', values: row, evidence: {source_cells: [cell]}, limitations: []}];
    return {prepared: f.prepared, cell, field, row};
  }
  it('preserves an empty column path without inventing a label', () => {
    const f = tableFixture(); const result = validateStructuredSource(f.prepared);
    expect(result.records[0].values.fields).toEqual([f.field]);
    expect(f.field.column_path).toEqual([]);
  });
  it.each(['value', 'source_cell', 'row', 'column'] as const)('still rejects incorrect %s associations for an unlabelled column', key => {
    const f = tableFixture();
    if (key === 'value') f.field.value = 'Completed';
    if (key === 'source_cell') f.field.source_cell = 'another-cell';
    if (key === 'row') f.row.row = 2;
    if (key === 'column') f.field.column = 1;
    expect(() => validateStructuredSource(f.prepared)).toThrow('TABLE_CELL_EVIDENCE_MISMATCH');
  });
  it('rejects placeholder empty strings instead of an honest empty path', () => {
    const f = tableFixture(); f.field.column_path = [''];
    expect(() => validateStructuredSource(f.prepared)).toThrow();
  });
  it('continues to accept source-labelled columns', () => {
    const f = tableFixture(); f.field.column_path = ['Module 1'];
    expect(() => validateStructuredSource(f.prepared)).not.toThrow();
  });
});

describe('publisher URL edition provenance', () => {
  it('leaves historical unspecified provenance absent', () => {
    const f = fixture(); expect(validateStructuredSource(f.prepared).source.url_provenance).toBeUndefined();
  });
  it.each(['exact_bytes', 'related_publisher_edition'] as const)('accepts a truthful %s relationship and rejects its inverse', relationship => {
    const f = fixture();
    f.prepared.source.url_provenance = {relationship, linked_sha256: relationship === 'exact_bytes' ? f.prepared.source.sha256 : 'e'.repeat(64), note: 'Publisher edition relationship checked.'};
    expect(validateStructuredSource(f.prepared).source.url_provenance).toEqual(f.prepared.source.url_provenance);
    f.prepared.source.url_provenance.linked_sha256 = relationship === 'exact_bytes' ? 'e'.repeat(64) : f.prepared.source.sha256;
    expect(() => validateStructuredSource(f.prepared)).toThrow('SOURCE_URL_PROVENANCE_MISMATCH');
  });
  it('requires a substantive provenance note', () => {
    const f = fixture(); f.prepared.source.url_provenance = {relationship: 'exact_bytes', linked_sha256: f.prepared.source.sha256, note: '  '};
    expect(() => validateStructuredSource(f.prepared)).toThrow();
  });
  it('retains linked-edition metadata in the staged descriptor', async () => {
    const f = fixture(); f.prepared.source.url_provenance = {relationship: 'related_publisher_edition', linked_sha256: 'e'.repeat(64), note: 'Same report, different publisher bytes.'};
    const expectedSha256 = f.save(); f.receipt.prepared_sha256 = expectedSha256; f.saveReceipt();
    const db = stagingClient();
    await importStructuredIec({file: f.file, expectedSha256, receipt: f.receiptPath, mode: 'stage'}, async () => db.db);
    expect(db.descriptor()).toMatchObject({descriptor: {source_url_provenance: f.prepared.source.url_provenance}});
  });
});


describe('structured import execution boundaries', () => {
  it('rejects unsupported runtime modes before loading a database client', async () => {
    const f = fixture(); const db = stagingClient(); const load = vi.fn(async () => db.db);
    const options = {file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'preview'} as unknown as StructuredImportOptions;
    await expect(importStructuredIec(options, load)).rejects.toThrow('INVALID_STRUCTURED_IMPORT_MODE');
    expect(load).not.toHaveBeenCalled();
  });
  it('accepts equivalent descriptor objects after database key reordering', async () => {
    const f = fixture(); const db = stagingClient('reordered_descriptor');
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'stage'}, async () => db.db)).resolves.toMatchObject({status: 'staged', records: 2});
  });
  it('refuses mismatched same-version descriptor metadata before staging or publishing', async () => {
    const f = fixture(); const db = stagingClient('descriptor');
    await expect(importStructuredIec({file: f.file, expectedSha256: f.expectedSha256, receipt: f.receiptPath, mode: 'publish'}, async () => db.db)).rejects.toThrow('IEC_VERSION_DESCRIPTOR_CONFLICT');
    expect(db.rpc).not.toHaveBeenCalled();
  });
});


describe('structured importer command-line parsing', () => {
  const required = ['--file=/fixture/prepared.json', '--sha256=' + 'a'.repeat(64)];
  it('defaults to offline verification', () => {
    expect(parseStructuredImportArgs(required)).toMatchObject({mode: 'verify', file: '/fixture/prepared.json'});
  });
  it.each(['--mode=verify', '--file=/another.json', '--sha256=' + 'b'.repeat(64), '--receipt=/second.json'])('rejects duplicated %s even if the later value would be accepted', duplicate => {
    const first = duplicate.startsWith('--mode=') ? ['--mode=publish'] : duplicate.startsWith('--receipt=') ? ['--receipt=/first.json'] : [];
    expect(() => parseStructuredImportArgs([...required, ...first, duplicate])).toThrow('DUPLICATE_STRUCTURED_IMPORT_ARGUMENT');
  });
  it.each(['--mode=preview', '--mode=', '--execute', '--unknown=value', '--file'])('rejects malformed or unsupported argument %s', argument => {
    expect(() => parseStructuredImportArgs([...required, argument])).toThrow();
  });
});
