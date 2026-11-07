import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import { hashText, recordSetHash, reviewReceiptSchema, validateStructuredSource } from '../../lib/iec/structured';

export interface StructuredImportOptions { file: string; expectedSha256: string; receipt?: string; mode: 'verify' | 'stage' | 'publish' }
export async function importStructuredIec(options: StructuredImportOptions, loadClient: () => Promise<SupabaseClient>) {
  if (!['verify', 'stage', 'publish'].includes(options.mode)) throw new Error('INVALID_STRUCTURED_IMPORT_MODE');
  const bytes = readFileSync(options.file);
  if (hashText(bytes) !== options.expectedSha256) throw new Error('PREPARED_HASH_MISMATCH');
  const prepared = validateStructuredSource(JSON.parse(bytes.toString()));
  for (const b of [prepared.source, ...prepared.input_bindings]) {
    if (hashText(readFileSync(b.path)) !== b.sha256) throw new Error('INPUT_BINDING_CHANGED');
  }
  const setHash = recordSetHash(prepared.records);
  if (options.mode === 'verify') return { status: 'verified_pending_review', records: prepared.records.length, recordSetSha256: setHash };
  if (!options.receipt) throw new Error('INDEPENDENT_REVIEW_RECEIPT_REQUIRED');
  const receiptBytes = readFileSync(options.receipt);
  const receipt = reviewReceiptSchema.parse(JSON.parse(receiptBytes.toString()));
  if (receipt.prepared_sha256 !== options.expectedSha256 || receipt.source_sha256 !== prepared.source.sha256
    || receipt.record_count !== prepared.records.length || receipt.record_set_sha256 !== setHash) throw new Error('REVIEW_RECEIPT_MISMATCH');
  const descriptor = { dataset_key: prepared.dataset_key, dataset_kind: prepared.dataset_kind, source_url: prepared.source.url,
    source_pages: prepared.source.pages, source_sha256: prepared.source.sha256, prepared_sha256: options.expectedSha256,
    expected_records: prepared.records.length, expected_set_sha256: setHash, review_receipt_sha256: hashText(receiptBytes),
    descriptor: { schema_version: prepared.schema_version, input_bindings: prepared.input_bindings, review: receipt,
      source_url_provenance: prepared.source.url_provenance ?? null } };
  const db = await loadClient();
  const inserted = await db.from('iec_source_versions').upsert(descriptor, { onConflict: 'prepared_sha256', ignoreDuplicates: true });
  if (inserted.error) throw new Error(`IEC_VERSION_STAGE_FAILED: ${inserted.error.code}`);
  const existing = await db.from('iec_source_versions').select('*').eq('prepared_sha256', options.expectedSha256).single();
  if (existing.error || !existing.data) throw new Error('IEC_VERSION_READ_FAILED');
  for (const key of ['dataset_key', 'dataset_kind', 'source_url', 'source_pages', 'source_sha256', 'expected_records', 'expected_set_sha256', 'review_receipt_sha256'] as const) {
    if (existing.data[key] !== descriptor[key]) throw new Error('IEC_VERSION_CONFLICT');
  }
  if (!isDeepStrictEqual(existing.data.descriptor, descriptor.descriptor)) throw new Error('IEC_VERSION_DESCRIPTOR_CONFLICT');
  const id = String(existing.data.id);
  for (let i = 0; i < prepared.records.length; i += 250) {
    const staged = await db.rpc('stage_iec_source_records', { p_version: id, p_records: prepared.records.slice(i, i + 250).map(r => JSON.stringify(r)) });
    if (staged.error) throw new Error(`IEC_RECORD_STAGE_FAILED: ${staged.error.code}`);
  }
  // Verify actual persisted bytes before making the edition visible to readers.
  const expected = new Map(prepared.records.map(r => [r.record_id, JSON.stringify(r)]));
  let cursor = '';
  let checked = 0;
  while (true) {
    const result = await db.from('iec_source_records').select('record_id,record_text,record_sha256')
      .eq('version_id', id).gt('record_id', cursor).order('record_id').limit(500);
    if (result.error) throw new Error('IEC_PERSISTED_READ_FAILED');
    const rows = result.data ?? [];
    if (!rows.length) break;
    for (const r of rows) {
      if (expected.get(r.record_id) !== r.record_text || hashText(r.record_text) !== r.record_sha256) throw new Error('IEC_PERSISTED_RECORD_MISMATCH');
      expected.delete(r.record_id); checked++;
    }
    cursor = rows[rows.length - 1].record_id;
  }
  if (expected.size || checked !== prepared.records.length) throw new Error('IEC_PERSISTED_COUNT_MISMATCH');
  if (options.mode === 'publish') {
    const published = await db.rpc('publish_iec_source_version', { p_version: id });
    if (published.error) throw new Error(`IEC_PUBLISH_FAILED: ${published.error.code}`);
    const check = await db.from('iec_source_versions').select('status').eq('id', id).single();
    if (check.error || check.data?.status !== 'published') throw new Error('IEC_PUBLICATION_NOT_CONFIRMED');
  }
  return { status: options.mode === 'publish' ? 'published' : existing.data.status === 'published' ? 'already_published' : 'staged', versionId: id, records: checked };
}
export function parseStructuredImportArgs(argv: string[]): StructuredImportOptions {
  const args = new Map<string, string>();
  for (const argument of argv) {
    const match = /^(--file|--sha256|--receipt|--mode)=(.+)$/.exec(argument);
    if (!match) throw new Error(`INVALID_STRUCTURED_IMPORT_ARGUMENT: ${argument}`);
    if (args.has(match[1])) throw new Error(`DUPLICATE_STRUCTURED_IMPORT_ARGUMENT: ${match[1]}`);
    args.set(match[1], match[2]);
  }
  const file = args.get('--file'), expectedSha256 = args.get('--sha256');
  if (!file || !expectedSha256) throw new Error('--file and --sha256 are required');
  const mode = args.get('--mode') ?? 'verify';
  if (mode !== 'verify' && mode !== 'stage' && mode !== 'publish') throw new Error('INVALID_STRUCTURED_IMPORT_MODE');
  return { file, expectedSha256, receipt: args.get('--receipt'), mode };
}
async function main() {
  const options = parseStructuredImportArgs(process.argv.slice(2));
  const result = await importStructuredIec(options, async () => {
    const { createClient } = await import('@supabase/supabase-js');
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL, key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) throw new Error('MISSING_EXECUTION_CREDENTIALS');
    return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  });
  console.log(JSON.stringify(result));
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(e => { console.error(e.message); process.exitCode = 1; });
