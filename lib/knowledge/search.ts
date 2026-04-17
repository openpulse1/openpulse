import { createClient } from '@supabase/supabase-js';
import { embedText } from './embed';

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

export interface SearchResult {
  content: string;
  source: string;
  source_type: string;
  section?: string;
  similarity: number;
}

export async function searchKnowledgeBase(
  query: string,
  limit = 5
): Promise<SearchResult[]> {
  try {
    const queryEmbedding = await embedText(query);

    const { data, error } = await supabase.rpc('match_knowledge_base', {
      query_embedding: queryEmbedding,
      match_threshold: 0.5,
      match_count: limit,
    });

    if (error) {
      console.error('[knowledge/search] RPC error:', error.message);
      return searchByKeyword(query, limit);
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (data ?? []).map((row: any) => ({
      content: row.content ?? row.chunk_text ?? '',
      source: row.source ?? row.document_name ?? '',
      source_type: row.source_type ?? row.document_type ?? '',
      section: row.section ?? undefined,
      similarity: Number(row.similarity ?? 0),
    }));
  } catch (err) {
    console.error('[knowledge/search] Error:', err instanceof Error ? err.message : err);
    return [];
  }
}

async function searchByKeyword(query: string, limit: number): Promise<SearchResult[]> {
  const keywords = query.toLowerCase().split(/\s+/).filter((w) => w.length > 3);
  if (keywords.length === 0) return [];

  const { data } = await supabase
    .from('knowledge_base')
    .select('content, chunk_text, source, document_name, source_type, document_type, section')
    .textSearch('chunk_text', keywords.join(' | '))
    .limit(limit);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (data ?? []).map((row: any) => ({
    content: row.content ?? row.chunk_text ?? '',
    source: row.source ?? row.document_name ?? '',
    source_type: row.source_type ?? row.document_type ?? '',
    section: row.section ?? undefined,
    similarity: 0.5,
  }));
}
