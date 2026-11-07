import { createHash } from 'node:crypto';
import { BedrockAgentRuntimeClient, RerankCommand, type RerankResult } from '@aws-sdk/client-bedrock-agent-runtime';

export type RerankPassage = { id: string; text: string };

// I keep one client per credential pair so shadow calls share the SDK's pooled
// connections instead of opening a fresh client and socket per request. A
// request that runs past its deadline tears the client down, so a client that
// ignores abort cannot keep a hung socket alive for later calls.
let cached: { key: string; client: BedrockAgentRuntimeClient } | undefined;

function clientFor(accessKeyId: string, secretAccessKey: string): BedrockAgentRuntimeClient {
  const key = createHash('sha256').update(`${accessKeyId}\0${secretAccessKey}`).digest('hex');
  if (cached?.key === key) return cached.client;
  dropClient();
  // I disable SDK retries so one shadow observation can send at most one request.
  const client = new BedrockAgentRuntimeClient({
    region: 'eu-central-1', maxAttempts: 1,
    credentials: { accessKeyId, secretAccessKey },
  });
  cached = { key, client };
  return client;
}

function dropClient(): void {
  const current = cached;
  cached = undefined;
  try { current?.client.destroy(); } catch { /* already gone */ }
}

/** Test hook: forget the shared client. */
export function resetRerankClientForTests(): void {
  dropClient();
}

type RerankOutcome = { order: string[]; scores: Record<string, number>; latencyMs: number };

function readOrder(
  results: RerankResult[] | undefined,
  passages: RerankPassage[],
  topN: number,
): Pick<RerankOutcome, 'order' | 'scores'> | null {
  if (!Array.isArray(results) || results.length !== topN) return null;
  const seen = new Set<number>();
  const entries: Array<[string, number]> = [];
  for (const result of results) {
    const index = result?.index;
    const score = result?.relevanceScore;
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= passages.length
      || seen.has(index) || typeof score !== 'number' || !Number.isFinite(score)) return null;
    seen.add(index);
    entries.push([passages[index]!.id, score]);
  }
  return { order: entries.map(([id]) => id), scores: Object.fromEntries(entries) };
}

export async function rerankPassages(
  query: string,
  passages: RerankPassage[],
  opts: { topN: number; deadlineMs: number },
): Promise<RerankOutcome | null> {
  try {
    const accessKeyId = process.env.BEDROCK_RERANK_ACCESS_KEY_ID;
    const secretAccessKey = process.env.BEDROCK_RERANK_SECRET_ACCESS_KEY;
    if (!accessKeyId?.trim() || !secretAccessKey?.trim() || !query.trim()
      || passages.length === 0 || passages.length > 100
      || !Number.isInteger(opts.topN) || opts.topN < 1
      || !Number.isFinite(opts.deadlineMs) || opts.deadlineMs <= 0 || opts.deadlineMs > 2_147_483_647
      || passages.some(({ id }) => !id.trim())
      || new Set(passages.map(({ id }) => id)).size !== passages.length) return null;

    const begun = performance.now();
    const topN = Math.min(opts.topN, passages.length);
    const controller = new AbortController();
    const client = clientFor(accessKeyId, secretAccessKey);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const command = new RerankCommand({
        queries: [{ type: 'TEXT', textQuery: { text: query } }],
        sources: passages.map(({ text }) => ({
          type: 'INLINE', inlineDocumentSource: { type: 'TEXT', textDocument: { text: text.slice(0, 4000) } },
        })),
        rerankingConfiguration: {
          type: 'BEDROCK_RERANKING_MODEL',
          bedrockRerankingConfiguration: {
            modelConfiguration: { modelArn: 'arn:aws:bedrock:eu-central-1::foundation-model/cohere.rerank-v3-5:0' },
            numberOfResults: topN,
          },
        },
      });
      const remainingMs = opts.deadlineMs - (performance.now() - begun);
      if (remainingMs <= 0) return null;
      // I race the deadline as well as aborting: a client that ignores abort
      // must not hold up the original evidence indefinitely.
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          if (cached?.client === client) dropClient();
          resolve(null);
        }, remainingMs);
      });
      const response = await Promise.race([client.send(command, { abortSignal: controller.signal }), timeout]);
      if (!response || controller.signal.aborted || performance.now() - begun >= opts.deadlineMs) return null;
      const ranked = readOrder(response.results, passages, topN);
      return ranked ? { ...ranked, latencyMs: Math.round(performance.now() - begun) } : null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  } catch {
    // I keep provider exceptions out of logs because they can contain input text.
    return null;
  }
}
