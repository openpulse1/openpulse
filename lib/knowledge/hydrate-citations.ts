import type { SupabaseClient } from '@supabase/supabase-js';
import { createHash } from 'node:crypto';
import { chunkProvenanceSchema, citationSection, type CitationMetadata } from './provenance';
import { resolveSourceDate, sourceDateEvidenceEnabled } from './source-date-evidence';

interface RetrievedChunk extends CitationMetadata {
  id?: string;
  content: string;
  source: string;
  source_type: string;
  chunk_index?: number | null;
  section?: string;
}

/** RPCs return ranking fields, not the complete source record. Hydrate only the
 * selected IDs, and bind metadata to their exact text before rendering it. */
export async function hydrateCitations<T extends RetrievedChunk>(client: SupabaseClient, results: T[]): Promise<Array<T & CitationMetadata & { section?: string }>> {
  const ids = [...new Set(results.flatMap(r => r.id && !('source_provenance' in r) ? [r.id] : []))];
  const rows: Record<string, unknown>[] = results.filter(r => 'source_provenance' in r).map(r => ({
    id: r.id, content: r.content, chunk_index: r.chunk_index, source_title: r.source, document_type: r.source_type,
    source_url: r.source_url, source_author: r.source_author, published_at: r.published_at,
    page_start: r.page_start, page_end: r.page_end, source_provenance: r.source_provenance,
  }));
  for (let offset = 0; offset < ids.length; offset += 100) {
    const { data, error } = await client.from('knowledge_chunks')
      .select('id,content,source_title,document_type,chunk_index,source_url,source_author,published_at,page_start,page_end,source_provenance')
      .in('id', ids.slice(offset, offset + 100));
    if (error) throw new Error(`KNOWLEDGE_CITATION_READ_FAILED: ${error.message}`);
    rows.push(...(data ?? []));
  }
  const byId = new Map(rows.map(row => [row.id, row]));
  return results.flatMap(result => {
    if (!result.id) return [result];
    const row = byId.get(result.id);
    // A concurrently replaced document cannot acquire the new version's pages.
    if (!row || row.content !== result.content || row.source_title !== result.source
      || row.document_type !== result.source_type || row.chunk_index !== result.chunk_index) return [];
    const p = validateCitationBinding(row, result.content);
    const metadata: CitationMetadata = {
      source_url: typeof row.source_url === 'string' ? row.source_url : null,
      source_author: typeof row.source_author === 'string' ? row.source_author : null,
      published_at: typeof row.published_at === 'string' ? row.published_at : null,
      page_start: p?.page_start ?? null, page_end: p?.page_end ?? null, source_provenance: p, source_date_evidence: null,
    };
    if (sourceDateEvidenceEnabled() && p) metadata.source_date_evidence = resolveSourceDate({
      chunkId: result.id, sourceUrl: p.source_url, sourceSha256: p.original_sha256, chunkText: result.content,
      existingPublishedAt: metadata.published_at, sourceProvenance: p, pageStart: p.page_start, pageEnd: p.page_end,
    });
    return [{ ...result, ...metadata, section: citationSection(metadata, result.section) }];
  });
}

/** Validate a complete Search hit before accepting its rank, and again at
 * the shared rendering boundary for results from every retrieval path. */
export function validateCitationBinding(row: Record<string, unknown>, content: string) {
  const p = row.source_provenance == null ? null : chunkProvenanceSchema.parse(row.source_provenance);
  if (p && (p.chunk_sha256 !== createHash('sha256').update(content).digest('hex')
    || row.page_start !== p.page_start || row.page_end !== p.page_end
    || row.source_url !== p.source_url || row.source_author !== p.source_author
    || (typeof row.published_at === 'string' ? row.published_at.slice(0, 10) : null) !== p.publication_date)) {
    throw new Error('KNOWLEDGE_CITATION_CONTENT_MISMATCH');
  }
  if (!p && (row.page_start != null || row.page_end != null)) throw new Error('KNOWLEDGE_CITATION_UNBOUND_PAGES');
  return p;
}
