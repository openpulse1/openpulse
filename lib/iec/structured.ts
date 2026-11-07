import { createHash } from 'node:crypto';
import { z } from 'zod';

export const sourceHash = z.string().regex(/^[0-9a-f]{64}$/);
export const datasetKinds = ['nominations', 'stations', 'mobile_stops', 'timetable', 'funding', 'report_observations'] as const;
const kinds = ['nomination', 'station', 'mobile_stop', 'event', 'donation', 'balance', 'table_row', 'figure_record'] as const;
const jsonObject = z.record(z.string(), z.json());
export const structuredRecordSchema = z.object({
  record_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/),
  source_sha256: sourceHash,
  physical_page: z.number().int().positive(),
  kind: z.enum(kinds),
  province: z.string().optional(), municipality: z.string().optional(),
  ward: z.string().regex(/^\d{8}$/).optional(), voting_district: z.string().regex(/^\d{8}$/).optional(),
  party: z.string().optional(),
  values: jsonObject,
  evidence: jsonObject.refine(v => Object.keys(v).length > 0, 'Evidence required'),
  limitations: z.array(z.string()),
});
export const preparedIecSchema = z.object({
  schema_version: z.literal('iec_structured_source_v1'),
  dataset_key: z.string().min(1).max(160), dataset_kind: z.enum(datasetKinds),
  source: z.object({ path: z.string().min(1), sha256: sourceHash, pages: z.number().int().positive(), url: z.url().startsWith('https://'),
    url_provenance: z.object({ relationship: z.enum(['exact_bytes', 'related_publisher_edition']), linked_sha256: sourceHash, note: z.string().trim().min(1) }).optional(),
  }),
  input_bindings: z.array(z.object({ path: z.string().min(1), sha256: sourceHash })).min(1),
  review_approval: z.literal('pending'), retrieval_eligibility: z.literal('blocked'),
  records: z.array(structuredRecordSchema).min(1).max(250_000),
});
export type PreparedIec = z.infer<typeof preparedIecSchema>;
export type IecRecord = z.infer<typeof structuredRecordSchema>;
export const reviewReceiptSchema = z.object({
  review_approval: z.literal('approved'), prepared_sha256: sourceHash, source_sha256: sourceHash,
  record_count: z.number().int().positive(), record_set_sha256: sourceHash,
  reviewed_by: z.string().trim().min(1), reviewed_at: z.iso.datetime(),
});
export const hashText = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export function recordSetHash(records: IecRecord[]): string {
  return hashText([...records].sort((a, b) => a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0).map(r => `${r.record_id}:${hashText(JSON.stringify(r))}`).join('\n'));
}
const allowedKinds: Record<PreparedIec['dataset_kind'], readonly IecRecord['kind'][]> = {
  nominations: ['nomination'], stations: ['station'], mobile_stops: ['mobile_stop'], timetable: ['event'],
  funding: ['donation', 'balance'], report_observations: ['table_row', 'figure_record'],
};

const requiredText = z.string().min(1);
const nominationValues = z.object({ province: requiredText, municipality: requiredText, party: requiredText, given_names: z.string(), surname: z.string(),
  ward_or_list_order_kind: z.enum(['ward_code', 'list_order']), value_status: z.record(z.string(), z.enum(['printed','blank_in_source'])) });
const nominationCell = z.object({ word_indices: z.array(z.number().int().nonnegative()), bbox: z.array(z.number()).length(4).nullable() });
const locationValues = z.object({ province: requiredText, municipality: requiredText, ward: z.string().regex(/^\d{8}$/), voting_district: z.string().regex(/^\d{8}$/), station_name: requiredText, address: requiredText });

export function validateStructuredSource(value: unknown): PreparedIec {
  const p = preparedIecSchema.parse(value);
  const linked = p.source.url_provenance;
  if (linked && (linked.relationship === 'exact_bytes') !== (linked.linked_sha256 === p.source.sha256)) {
    throw new Error('SOURCE_URL_PROVENANCE_MISMATCH');
  }
  const ids = new Set<string>();
  for (const r of p.records) {
    if (ids.has(r.record_id) || r.source_sha256 !== p.source.sha256 || r.physical_page > p.source.pages
      || !allowedKinds[p.dataset_kind].includes(r.kind)) throw new Error('INVALID_SOURCE_RECORD_BINDING');
    ids.add(r.record_id);
    const v = r.values;
    const text = requiredText;
    if (r.kind === 'station' || r.kind === 'mobile_stop') {
      const place = locationValues.parse(v);
      for (const key of ['province', 'municipality', 'ward', 'voting_district'] as const) {
        if (r[key] !== place[key]) throw new Error('LOCATION_FILTER_MISMATCH');
      }
      for (const key of ['province', 'municipality', 'ward', 'voting_district', 'station_name', 'address']) {
        const cell = z.record(z.string(), z.json()).parse(r.evidence[key]);
        const expected = v[key];
        if (r.kind === 'station' && (cell.value !== expected || !Array.isArray(cell.source_word_indices) || !Array.isArray(cell.bbox))) throw new Error('STATION_EVIDENCE_MISMATCH');
        if (r.kind === 'mobile_stop') {
          const value = cell.kind === 'continuation' ? z.record(z.string(), z.json()).parse(cell.identity_anchor).value : cell.value;
          if (value !== expected) throw new Error('MOBILE_IDENTITY_EVIDENCE_MISMATCH');
        }
      }
    }
    if (r.kind === 'event') {
      z.object({ date: z.iso.date(), event: text, category: text }).parse(v);
      z.object({ date: jsonObject, event: jsonObject, general_rule: jsonObject, source_year_evidence: z.json() }).parse(r.evidence);
    }
    if (r.kind === 'balance') {
      z.object({ balance_id: text, section: text, entity_role: text, entity_name: text,
        current_amount_cents: z.number().int().nonnegative().nullable(), cumulative_amount_cents: z.number().int().nonnegative().nullable(),
        semantics: text }).parse(v);
      z.object({ row: jsonObject, group_anchor: jsonObject, source_semantics: z.json() }).parse(r.evidence);
    }
    if (r.kind === 'table_row') {
      const row = z.object({ table_id: z.number().int().positive(), title: text, row: z.number().int().nonnegative(), row_label: z.string(),
        fields: z.array(z.object({ column: z.number().int().nonnegative(), column_path: z.array(z.string().min(1)), value: z.string(), source_cell: text, value_status: text })).min(1) }).parse(v);
      const cells = z.array(z.object({ id: text, row: z.number().int().nonnegative(), column: z.number().int().nonnegative(), text: z.string() })).min(1).parse(r.evidence.source_cells);
      // An empty path preserves an unlabelled source column; its value still
      // has to match the exact cell at the declared row and column.
      if (new Set(cells.map(c => c.id)).size !== cells.length) throw new Error('TABLE_CELL_EVIDENCE_MISMATCH');
      for (const field of row.fields) if (!cells.some(c => c.id === field.source_cell && c.row === row.row && c.column === field.column && c.text.split(/\s+/).join(' ').trim() === field.value.split(/\s+/).join(' ').trim())) throw new Error('TABLE_CELL_EVIDENCE_MISMATCH');
    }
    if (r.kind === 'figure_record') {
      z.object({ figure_id: z.number().int().positive(), title: text, fields: jsonObject.refine(v => Object.keys(v).length > 0) }).parse(v);
      z.object({ original_page: z.literal(r.physical_page), bbox: z.array(z.number()).length(4), value_policy: text, review_method: text }).parse(r.evidence);
    }
    if (r.kind === 'nomination') {
      const nomination = nominationValues.parse(v);
      if (r.province !== nomination.province || r.municipality !== nomination.municipality || r.party !== nomination.party
        || (nomination.ward_or_list_order_kind === 'ward_code' ? r.ward !== v.ward_or_list_order : r.ward !== undefined)) throw new Error('NOMINATION_FILTER_MISMATCH');
      for (const key of ['province','municipality','party','ward_or_list_order','masked_id','given_names','surname']) {
        const evidence = nominationCell.parse(r.evidence[key]);
        if (typeof v[key] !== 'string' || (v[key] === '' ? nomination.value_status[key] !== 'blank_in_source' || evidence.word_indices.length !== 0 : nomination.value_status[key] !== 'printed' || evidence.word_indices.length === 0)) throw new Error('NOMINATION_VALUE_STATUS_MISMATCH');
      }
      if (typeof v.masked_id !== 'string' || (!/^[0-9* ]+$/.test(v.masked_id) || !v.masked_id.includes('*') || (!/^\d{6}\*{4}\d{2}\*$/.test(v.masked_id) && r.limitations.length === 0))
        || typeof v.ward_or_list_order !== 'string' || !/^\d+$/.test(v.ward_or_list_order)) throw new Error('INVALID_NOMINATION');
    }
    if (r.kind === 'mobile_stop') {
      for (const key of ['opens', 'closes']) {
        const cell = z.object({ kind: z.literal('printed'), value: z.string() }).parse(r.evidence[key]);
        if (cell.value !== v[key]) throw new Error('MOBILE_TIME_EVIDENCE_MISMATCH');
      }
      if (typeof v.opens !== 'string' || typeof v.closes !== 'string'
        || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(v.opens) || !/^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(v.closes)
        || typeof v.schedule_usable !== 'boolean' || (v.closes <= v.opens && v.schedule_usable)) throw new Error('INVALID_MOBILE_SCHEDULE');
    }
    if (r.kind === 'donation') {
      z.object({ record_id: text, financial_year: text, quarter: z.number().int().min(1).max(4),
        receipt_date: text, amount_source: text, reporting_block: text }).parse(v);
      z.object({ row: jsonObject, group_anchor: jsonObject, source_semantics: z.json() }).parse(r.evidence);
    }
    if (r.kind === 'donation' && (!Number.isSafeInteger(v.amount_cents) || (v.amount_cents as number) < 0
      || !['9(1)', '9(2)', '3(3)(a)'].includes(String(v.section)))) throw new Error('INVALID_DONATION');
  }
  return p;
}
