import type { SupabaseClient } from '@supabase/supabase-js';
import { sha256 } from './discovery';
import type { ObservationSource } from './surface-observations';
import { createObservation, observationInputSchema, stageObservations, type ObservationInput } from './observations';
import { createPublishedCorpusConnector,type PublishedCorpusConnector } from './published-corpus-connections';
import { hasPersonReadinessDiagnostic } from './person-readiness';

export const CORPUS_SOURCES = ['articles', 'knowledge_chunks', 'pmg_content'] as const;
export type CorpusSource = typeof CORPUS_SOURCES[number];
export const CORPUS_PAGE_SIZE = 10;
export const CORPUS_OBSERVATION_BATCH_SIZE = 100;

/** Candidate surfaces only. Capitalisation never establishes an identity. */
export function discoverNameSurfaces(text: string): string[] {
  return [...new Set(Array.from(nameMatches(text), match => match[0]))];
}

function trimNameParticles(name: string): string {
  const words = name.split(' ');
  const particles = new Set(['', 'van', 'der', 'de', 'du', 'of', 'the']);
  while (words.length && particles.has(words.at(-1)!)) words.pop();
  return words.join(' ');
}

function* nameMatches(text: string) {
  const names = /(?<![\p{L}\p{M}])\p{Lu}[\p{L}\p{M}'’\-]+(?: +(?:van|der|de|du|of|the|\p{Lu}[\p{L}\p{M}'’\-]+)){1,7}/gu;
  const acronyms = /(?<![\p{L}\p{M}\p{N}_])\p{Lu}{2,12}(?![\p{L}\p{M}\p{N}_])/gu;
  const matches = [...text.matchAll(names), ...text.matchAll(acronyms)]
    .sort((a, b) => a.index - b.index || b[0].length - a[0].length);
  let end = 0;
  for (const match of matches) {
    if (match.index < end) continue;
    end = match.index + match[0].length;
    match[0] = trimNameParticles(match[0]);
    if (match[0].length <= 256) yield match;
  }
}

export const CORPUS_COLUMNS = {
  articles: 'id,url,title,content,published_at,platform',
  knowledge_chunks: 'id,source_url,content,published_at,page_start,page_end,page_basis:source_provenance->>page_reference_basis',
  pmg_content: 'id,source_url,title,body,published_at',
} as const;
const SOURCE_CLASSES = { articles: 'news', pmg_content: 'parliament', knowledge_chunks: 'document' } as const;

export function corpusSourceFor(table: CorpusSource, row: Record<string, unknown>): ObservationSource | null {
  // Other platforms retain their own pipeline and source authority.
  if (table === 'articles' && row.platform !== 'rss') return null;
  const text = [row.title, table === 'pmg_content' ? row.body : row.content]
    .filter((value): value is string => typeof value === 'string' && value.length > 0).join('\n\n');
  if (!text) return null;
  const url = table === 'articles' ? row.url : row.source_url;
  return { sourceIdentity: table, sourceRecordId: String(row.id),
    sourceUrl: typeof url === 'string' ? url : null,
    sourceClass: SOURCE_CLASSES[table],
    sourceSha256: sha256(text), text,
    // Entity evidence cites PDF pages; a spreadsheet row is not a page, so it is left uncited.
    pageStart: typeof row.page_start === 'number' && row.page_basis !== 'source_table_row_1_based' ? row.page_start : null,
    pageEnd: typeof row.page_end === 'number' && row.page_basis !== 'source_table_row_1_based' ? row.page_end : null,
    publishedAt: typeof row.published_at === 'string' ? row.published_at : null };
}

/** Match the complete record first, retaining each physical mention exactly once. */
export function* observeCorpusSource(source: ObservationSource) {
  if (source.text.length > 1_000_000) throw new Error('DISCOVERY_INPUT_TOO_LARGE');
  const chars = Array.from(source.text);
  let codeUnitCursor = 0;
  let codePointCursor = 0;
  for (const match of nameMatches(source.text)) {
    codePointCursor += Array.from(source.text.slice(codeUnitCursor, match.index)).length;
    codeUnitCursor = match.index;
    const windowStart = Math.max(0, Math.floor(codePointCursor / 1200) * 1200 - 200);
    const text = chars.slice(windowStart, windowStart + 1800).join('');
    const start = codePointCursor - windowStart;
    yield createObservation({ ...source, sourceRecordId: `${source.sourceRecordId}:${windowStart}`,
      text, contentSha256: sha256(text), name: match[0], start,
      end: start + Array.from(match[0]).length, extractionVersion: 'corpus-name-surfaces-v2' });
  }
}

async function stageCorpusRecords(db: SupabaseClient, source: CorpusSource, data: Record<string, unknown>[], deadline: number) {
  let observed = 0;
  let pending: ObservationInput[] = [];
  const flush = async () => {
    if (Date.now() >= deadline) throw new Error('DISCOVERY_SCAN_DEADLINE');
    const receipt = await stageObservations(db, pending);
    observed += receipt.inserted + receipt.unchanged;
    pending = [];
  };
  for (const raw of data) {
    const record = corpusSourceFor(source, raw);
    if (!record) continue;
    for (const row of observeCorpusSource(record)) {
      if (Date.now() >= deadline) throw new Error('DISCOVERY_SCAN_DEADLINE');
      pending.push(observationInputSchema.strip().parse(row));
      if (pending.length === CORPUS_OBSERVATION_BATCH_SIZE) await flush();
    }
  }
  await flush();
  return observed;
}

/** UUID keyset sweeps also revisit edited records; staging replays are idempotent. */
export async function scanCorpusPage(db: SupabaseClient, source: CorpusSource, deadline: number,connector?:PublishedCorpusConnector) {
  const { data: progress, error: progressError } = await db.from('entity_discovery_scan_progress')
    .select('after_id,revision').eq('source', source).maybeSingle();
  if (progressError) throw new Error('DISCOVERY_PROGRESS_UNAVAILABLE');
  let query = db.from(source).select(CORPUS_COLUMNS[source]).order('id', { ascending: true }).limit(CORPUS_PAGE_SIZE);
  if (progress?.after_id) query = query.gt('id', progress.after_id);
  const { data, error } = await query;
  if (error) throw new Error('DISCOVERY_SOURCE_UNAVAILABLE');
  const observed = await stageCorpusRecords(db, source, (data ?? []) as unknown as Record<string, unknown>[], deadline);
  const connected=connector?await connector.connect(((data??[]) as unknown as Record<string,unknown>[]).flatMap(row=>{
    const record=corpusSourceFor(source,row);return record?[record]:[];
  })):null;
  const rows = data ?? [];
  const last = rows.at(-1) as unknown as { id: string } | undefined;
  const { data: advanced, error: advanceError } = await db.rpc('advance_entity_discovery_scan', {
    p_source: source, p_revision: progress?.revision ?? 0, p_after_id: last?.id ?? null,
  });
  if (advanceError || advanced !== true) throw new Error('DISCOVERY_PROGRESS_CONFLICT');
  return { source, records: rows.length, observations: observed+(connected?.observations??0), sweepComplete: rows.length === 0,
    ...(connected?.personReadiness ? { personReadiness: connected.personReadiness } : {}),
    ...(connected?{connectionsInserted:connected.inserted,connectionsUnchanged:connected.unchanged,connectionsDeferred:connected.deferred}:{}) };
}

export async function scanCorpusBatch(db: SupabaseClient, source: CorpusSource, deadline: number) {
  const total = { source, records: 0, observations: 0, pages: 0, sweepComplete: false,connectionsInserted:0,connectionsUnchanged:0,connectionsDeferred:0 };
  const connector=await createPublishedCorpusConnector(db,deadline);
  while (total.pages < 20 && Date.now() + 5000 < deadline) {
    const page = await scanCorpusPage(db, source, deadline,connector);
    total.records += page.records;
    total.observations += page.observations;
    total.connectionsInserted+=page.connectionsInserted??0;total.connectionsUnchanged+=page.connectionsUnchanged??0;total.connectionsDeferred+=page.connectionsDeferred??0;
    total.pages++;
    if (page.sweepComplete) { total.sweepComplete = true; break; }
  }
  if (!total.pages) throw new Error('DISCOVERY_SCAN_DEADLINE');
  return { ...total, ...(hasPersonReadinessDiagnostic(connector.personReadiness) ? { personReadiness: connector.personReadiness } : {}) };
}
