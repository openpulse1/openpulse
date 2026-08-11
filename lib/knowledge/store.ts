import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { MAX_DOCUMENT_CHUNKS } from '@/lib/knowledge/limits';

let supabase: SupabaseClient | null = null;

function getSupabaseClient(): SupabaseClient {
  if (!supabase) {
    supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }

  return supabase;
}

export interface KnowledgeChunk {
  content: string;
  embedding: number[];
  source: string;
  source_type: string;
  section?: string;
  chunk_index: number;
  total_chunks: number;
  word_count: number;
}

export async function storeChunks(chunks: KnowledgeChunk[]): Promise<number> {
  if (chunks.length > MAX_DOCUMENT_CHUNKS) {
    throw new Error('DOCUMENT_CHUNK_LIMIT_EXCEEDED');
  }
  let stored = 0;
  for (let i = 0; i < chunks.length; i += 50) {
    const batch = chunks.slice(i, i + 50);
    // chunk_text mirrors content so legacy FTS search (lib/ai/knowledge-loader.ts)
    // keeps working. document_name/document_type mirror source/source_type.
    const rows = batch.map((c) => ({
      content: c.content,
      chunk_text: c.content,
      embedding: c.embedding,
      source: c.source,
      document_name: c.source,
      source_type: c.source_type,
      document_type: c.source_type,
      section: c.section ?? null,
      chunk_index: c.chunk_index,
      total_chunks: c.total_chunks,
      auto_fetched: false,
      metadata: {
        word_count: c.word_count,
        source_type: c.source_type,
        section: c.section ?? null,
      },
    }));

    const { error } = await getSupabaseClient().from('knowledge_base').insert(rows);

    if (error) {
      console.error('[knowledge/store] Insert error:', error.message);
    } else {
      stored += batch.length;
    }
  }
  return stored;
}
