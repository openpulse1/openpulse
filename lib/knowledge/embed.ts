import { randomInt } from 'node:crypto';
import OpenAI from 'openai';
import { MAX_DOCUMENT_CHUNKS } from '@/lib/knowledge/limits';

let openai: OpenAI | null = null;

function getOpenAIClient(): OpenAI {
  if (!openai) {
    openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }

  return openai;
}

/** Provider accepts an array per request; these bounds keep a single request
 *  well inside the per-request token ceiling while still amortising latency. */
export const EMBED_MAX_ITEMS_PER_REQUEST = 96;
export const EMBED_MAX_CHARS_PER_REQUEST = 180_000;
/** Single-text query ceiling. Document batches preserve complete inputs. */
export const EMBED_MAX_INPUT_CHARS = 8_000;
/** Batches in flight at once. Kept low deliberately: throughput here is not
 *  worth risking sustained rate-limit pressure on a shared provider quota. */
export const EMBED_CONCURRENCY = 2;
export const EMBED_MAX_ATTEMPTS = 4;

const EMBEDDING_MODEL = 'text-embedding-3-small';

export async function embedText(text: string): Promise<number[]> {
  const response = await getOpenAIClient().embeddings.create({
    model: EMBEDDING_MODEL,
    input: text.slice(0, EMBED_MAX_INPUT_CHARS),
  }, { maxRetries: 0, timeout: 8_000 });
  return response.data[0].embedding;
}

interface EmbedBatchWindow {
  start: number;
  texts: string[];
}

/** Splits inputs into requests bounded by both item count and total characters.
 *  Windows are contiguous and ordered, so a window's results map back onto the
 *  original indexes by offset alone. */
export function planEmbedBatches(
  texts: string[],
  maxItems = EMBED_MAX_ITEMS_PER_REQUEST,
  maxChars = EMBED_MAX_CHARS_PER_REQUEST
): EmbedBatchWindow[] {
  const windows: EmbedBatchWindow[] = [];
  let current: string[] = [];
  let currentChars = 0;
  let start = 0;

  for (let i = 0; i < texts.length; i++) {
    // Prepared document chunks are immutable source evidence. If the provider
    // rejects an oversized input, fail explicitly rather than embed a prefix.
    const text = texts[i];
    const wouldExceed =
      current.length > 0 && (current.length >= maxItems || currentChars + text.length > maxChars);

    if (wouldExceed) {
      windows.push({ start, texts: current });
      start = i;
      current = [];
      currentChars = 0;
    }

    current.push(text);
    currentChars += text.length;
  }

  if (current.length > 0) windows.push({ start, texts: current });
  return windows;
}

/** Rate limits and provider-side faults are worth retrying; a rejected request
 *  body never becomes valid by being sent again. */
export function isRetryableEmbeddingError(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  if (typeof status === 'number') {
    return status === 408 || status === 429 || status >= 500;
  }
  // No status means the request did not complete — transport level, retryable.
  return true;
}

function backoffDelayMs(attempt: number): number {
  const base = 500 * 2 ** (attempt - 1);
  // Jitter only spreads retry timing; randomInt keeps the linter's CSPRNG
  // requirement satisfied without weakening anything security-relevant.
  return base + randomInt(250);
}

async function embedWindow(texts: string[]): Promise<number[][]> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= EMBED_MAX_ATTEMPTS; attempt++) {
    try {
      const response = await getOpenAIClient().embeddings.create({
        model: EMBEDDING_MODEL,
        input: texts,
      });
      if (response.data.length !== texts.length) {
        throw new Error(
          `EMBEDDING_COUNT_MISMATCH: requested ${texts.length}, received ${response.data.length}`
        );
      }
      // Provider may return out of order; index is authoritative.
      const ordered: number[][] = new Array(texts.length);
      for (const item of response.data) ordered[item.index] = item.embedding;
      return ordered;
    } catch (error) {
      lastError = error;
      if (!isRetryableEmbeddingError(error) || attempt === EMBED_MAX_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, backoffDelayMs(attempt)));
    }
  }

  throw lastError;
}

export async function embedBatch(
  texts: string[],
  onProgress?: (done: number, total: number) => void
): Promise<number[][]> {
  if (texts.length > MAX_DOCUMENT_CHUNKS) {
    throw new Error('DOCUMENT_CHUNK_LIMIT_EXCEEDED');
  }
  if (texts.length === 0) return [];

  const windows = planEmbedBatches(texts);
  const results: number[][] = new Array(texts.length);
  let done = 0;
  let nextWindow = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const index = nextWindow;
      nextWindow += 1;
      if (index >= windows.length) return;

      const window = windows[index];
      const embeddings = await embedWindow(window.texts);
      for (let offset = 0; offset < embeddings.length; offset++) {
        results[window.start + offset] = embeddings[offset];
      }
      done += window.texts.length;
      onProgress?.(done, texts.length);
    }
  }

  const workerCount = Math.min(EMBED_CONCURRENCY, windows.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return results;
}
