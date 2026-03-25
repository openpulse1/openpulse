import { createServiceClient } from '@/lib/supabase/server';

const EMBEDDING_MODEL = 'text-embedding-3-small';
const EMBEDDING_DIMENSIONS = 1536;
const BATCH_SIZE = 20;

export async function generateEmbedding(text: string): Promise<number[]> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error('OPENAI_API_KEY not configured');
  }

  const response = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: EMBEDDING_MODEL,
      input: text.slice(0, 8000),
      dimensions: EMBEDDING_DIMENSIONS,
    }),
  });

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(`OpenAI embeddings error: ${response.status} ${errorBody}`);
  }

  const data = await response.json() as {
    data?: Array<{ embedding: number[] }>;
  };

  const embedding = data.data?.[0]?.embedding;
  if (!embedding) {
    throw new Error('No embedding returned from OpenAI');
  }

  return embedding;
}

export async function generateEmbeddingsForAllChunks(): Promise<{
  processed: number;
  skipped: number;
  failed: number;
}> {
  const db = createServiceClient();

  // Get all chunks without embeddings
  const { data: chunks, error } = await db
    .from('knowledge_base')
    .select('id, chunk_text')
    .is('embedding', null);

  if (error) throw error;
  if (!chunks || chunks.length === 0) {
    return { processed: 0, skipped: 0, failed: 0 };
  }

  let processed = 0;
  let failed = 0;

  // Process in batches
  for (let i = 0; i < chunks.length; i += BATCH_SIZE) {
    const batch = chunks.slice(i, i + BATCH_SIZE);

    for (const chunk of batch) {
      try {
        const embedding = await generateEmbedding(chunk.chunk_text);

        await db
          .from('knowledge_base')
          .update({ embedding })
          .eq('id', chunk.id);

        processed++;
      } catch (err) {
        console.error(`[embeddings] Failed to embed chunk ${chunk.id}:`, err instanceof Error ? err.message : err);
        failed++;
      }
    }
  }

  return { processed, skipped: 0, failed };
}
