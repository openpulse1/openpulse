import type { createServiceClient } from '@/lib/supabase/server';

export type CatalogueRequest = { manifestosOnly: boolean; years: string[] };

/** Catalogue questions ask what is stored, not what a sampled passage says. */
export function catalogueRequest(message: string): CatalogueRequest | null {
  const text = message.toLowerCase().trim().replace(/[?.,]/g, '').replace(/\s+/g, ' ');
  const years = [...new Set(text.match(/\b(?:19|20)\d{2}\b/g) ?? [])];
  const unqualified = text.replace(/\b(?:19|20)\d{2}\b/g, '').replace(/\s+/g, ' ').trim();
  const noun = '(?:party |political party )?(?:manifestos|documents)';
  const location = '(?: in| on)? (?:pulse|openpulse|the knowledge base)';
  const suffix = '(?: and (?:which|what) (?:election )?years (?:do they|they) cover)?';
  const which = new RegExp(`^(?:which|what) ${noun} (?:do (?:you|pulse|openpulse) (?:have|hold|contain)|are (?:available|live|stored|ingested)(?:${location})?)${suffix}$`);
  const list = new RegExp(`^(?:list|show me) (?:all )?(?:the )?${noun}(?:${location})?(?: and (?:their )?(?:election )?years)?$`);
  if (!which.test(unqualified) && !list.test(unqualified)) return null;
  return { manifestosOnly: /\bmanifestos\b/.test(unqualified), years };
}

type CatalogueRow = { source_title: string | null; document_type: string | null };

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
