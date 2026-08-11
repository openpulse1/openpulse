import OpenAI from 'openai';
import { MAX_DOCUMENT_CHUNKS } from '@/lib/knowledge/limits';

let openai: OpenAI | null = null;

function getOpenAIClient(): OpenAI {
  if (!openai) {
    openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }

  return openai;
}

export async function embedText(text: string): Promise<number[]> {
  const response = await getOpenAIClient().embeddings.create({
    model: 'text-embedding-3-small',
    input: text.slice(0, 8000),
  });
  return response.data[0].embedding;
}

export async function embedBatch(
  texts: string[],
  onProgress?: (done: number, total: number) => void
): Promise<number[][]> {
  if (texts.length > MAX_DOCUMENT_CHUNKS) {
    throw new Error('DOCUMENT_CHUNK_LIMIT_EXCEEDED');
  }
  const results: number[][] = [];
  for (let i = 0; i < texts.length; i++) {
    results.push(await embedText(texts[i]));
    onProgress?.(i + 1, texts.length);
    if (i > 0 && i % 10 === 0) {
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  return results;
}
