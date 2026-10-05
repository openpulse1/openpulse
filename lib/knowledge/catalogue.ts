import type { createServiceClient } from '@/lib/supabase/server';
import { manifestoSourceMatchesQuery } from '@/lib/knowledge/search';

export type CatalogueRequest = { manifestosOnly: boolean; years: string[] };

/** Catalogue questions ask what is stored, not what a sampled passage says. */
export function catalogueRequest(message: string): CatalogueRequest | null {
  const text = message.toLowerCase().trim().replace(/[?.,]/g, '').replace(/\s+/g, ' ');
  const years = [...new Set(text.match(/\b(?:19|20)\d{2}\b/g) ?? [])];
  const unqualified = text.replace(/\b(?:19|20)\d{2}\b/g, '').replace(/\s+/g, ' ').trim();
  const noun = '(?:(?:party|political party|election|local government|municipal)\\s+)?(?:manifestos?|documents?)';
  const location = '(?: in| on)? (?:pulse|openpulse|the knowledge base)';
  const suffix = '(?: and (?:which|what) (?:election )?years (?:do they|they) cover)?';
  const followOn = '(?: (?:list|name|show) (?:every |all |the )?(?:stored )?(?:party|parties)(?: and (?:their )?(?:edition|editions))?)?';
  const which = new RegExp(`^(?:which|what) ${noun} (?:do (?:you|pulse|openpulse) (?:have|hold|contain)|are (?:available|live|stored|ingested)(?:${location})?)${suffix}${followOn}$`);
  const list = new RegExp(`^(?:list|show me|name) (?:all |every )?(?:the )?(?:stored )?${noun}(?:${location})?(?: and (?:their )?(?:election )?years)?${followOn}$`);
  if (!which.test(unqualified) && !list.test(unqualified)) return null;
  return { manifestosOnly: /\bmanifestos?\b/.test(unqualified), years };
}

type CatalogueRow = { source_title: string | null; document_type: string | null };

export type DocumentPresence = { status: 'complete' | 'unavailable'; matching_titles: string[] };

/** Availability is checked independently of ranked passages. Only public title
 * metadata is read, and an incomplete/failed read can never establish absence. */
export async function readDocumentPresence(db: ReturnType<typeof createServiceClient>, queryText: string): Promise<DocumentPresence> {
  try {
    const titles = new Set<string>();
    const deadline = Date.now() + 4000;
    for (let page = 0; page < 20; page += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const { data, error } = await db.from('knowledge_chunks').select('source_title,document_type')
        .eq('document_type', 'manifesto').order('id').range(page * 1000, (page + 1) * 1000 - 1)
        .abortSignal(AbortSignal.timeout(remaining));
      if (error || !Array.isArray(data)) break;
      for (const row of data as CatalogueRow[]) {
        if (row.source_title && manifestoSourceMatchesQuery(row.source_title, queryText)) titles.add(row.source_title);
      }
      if (data.length < 1000) return { status: 'complete', matching_titles: [...titles].sort() };
    }
  } catch { /* Metadata failure is unknown availability, not an empty library. */ }
  return { status: 'unavailable', matching_titles: [] };
}

export function missingDocumentEvidenceResponse(presence?: DocumentPresence): string {
  if (presence?.status !== 'complete') return 'No supporting document passages were retrieved. I could not verify document availability.';
  if (!presence.matching_titles.length) return 'The library contains no reviewed manifesto edition matching this request.';
  return `The library contains ${presence.matching_titles.length} matching manifesto document${presence.matching_titles.length === 1 ? '' : 's'}, but no supporting passages were retrieved for this request.`;
}

/** This table is the shared public-source corpus. No client/session, source
 * content or private tenant table is read. Pagination prevents the default
 * row limit from silently turning the catalogue into a partial list. */
export async function sharedCatalogueResponse(
  db: ReturnType<typeof createServiceClient>, request: CatalogueRequest,
): Promise<string> {
  const titles = new Map<string, CatalogueRow>();
  const pageSize = 1000;
  const deadline = Date.now() + 10_000;
  for (let page = 0; page < 20; page += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('CATALOGUE_TIMEOUT');
    let query = db.from('knowledge_chunks').select('source_title,document_type').order('id');
    if (request.manifestosOnly) query = query.eq('document_type', 'manifesto');
    const { data, error } = await query.range(page * pageSize, (page + 1) * pageSize - 1)
      .abortSignal(AbortSignal.timeout(remaining));
    if (error || !Array.isArray(data)) throw new Error('CATALOGUE_READ_FAILED');
    for (const row of data as CatalogueRow[]) {
      if (typeof row.source_title !== 'string' || !row.source_title.trim()) continue;
      const title = row.source_title.replace(/[\r\n\t]+/g, ' ').trim();
      if (request.years.length && !request.years.some(year => title.includes(year))) continue;
      titles.set(title, { source_title: title, document_type: row.document_type });
    }
    if (data.length < pageSize) {
      const kind = request.manifestosOnly ? 'manifesto documents' : 'documents';
      const namedYears = request.years.join(' or ');
      const emptyYearDetail = namedYears ? ` with ${namedYears} in their titles` : '';
      const matchedYearDetail = namedYears ? ` matching ${namedYears}` : '';
      if (!titles.size) return `The current OpenPulse document library contains no ${kind}${emptyYearDetail}.`;
      const lines = [...titles.keys()].sort().map(title => `- ${title}`);
      return `The current OpenPulse document library contains ${titles.size} ${kind}${matchedYearDetail}:\n\n${lines.join('\n')}\n\nElection years and editions are shown in the document titles.`;
    }
  }
  throw new Error('CATALOGUE_LIMIT_EXCEEDED');
}
