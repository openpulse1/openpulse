import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { structuredRecordSchema } from './structured';

export const iecQuerySchema = z.strictObject({
  version: z.uuid(),
  kind: z.enum(['nomination', 'station', 'mobile_stop', 'event', 'donation', 'balance', 'table_row', 'figure_record']).optional(),
  ward: z.string().regex(/^\d{8}$/).optional(), voting_district: z.string().regex(/^\d{8}$/).optional(),
  municipality: z.string().min(1).max(160).optional(), party: z.string().min(1).max(250).optional(),
  after: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export async function readIecRecords(db: SupabaseClient, input: unknown) {
  const q = iecQuerySchema.parse(input);
  const edition = await db.from('iec_source_versions').select('id,dataset_key,dataset_kind,source_url,source_sha256,source_pages,expected_records,prepared_sha256,published_at,source_url_provenance:descriptor->source_url_provenance')
    .eq('id', q.version).eq('status', 'published').maybeSingle();
  if (edition.error) throw new Error('IEC_SOURCE_READ_FAILED');
  if (!edition.data) return null;
  const source = edition.data;
  let query = db.from('iec_source_records').select('record_id,body').eq('version_id', q.version).order('record_id').limit(q.limit + 1);
  for (const key of ['kind', 'ward', 'voting_district', 'municipality', 'party'] as const) {
    if (q[key]) query = query.eq(`body->>${key}`, q[key]);
  }
  if (q.after) query = query.gt('record_id', q.after);
  const result = await query;
  if (result.error) throw new Error('IEC_RECORD_READ_FAILED');
  const rows = result.data ?? [];
  const records = rows.slice(0, q.limit).map(r => structuredRecordSchema.parse(r.body));
  if (records.some(r => r.source_sha256 !== source.source_sha256 || r.physical_page > source.source_pages)) throw new Error('IEC_RECORD_SOURCE_MISMATCH');
  return { source, records, next_cursor: rows.length > q.limit ? records[records.length - 1].record_id : null,
    interpretation: 'Source observations from this exact edition. Nominations are not unique people. Donation and donor views and cumulative balances must not be added together. Source limitations accompany each record.' };
}
