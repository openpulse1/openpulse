import type { RerankCommandInput } from '@aws-sdk/client-bedrock-agent-runtime';
import { API_LIMITS, HARNESS_LIMITS, MODEL_ARN } from './config';
import { utf8Bytes } from './billing';

/** Truncates to at most `maxBytes` UTF-8 bytes without splitting a character. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const size = utf8Bytes(ch);
    if (used + size > maxBytes) break;
    out += ch;
    used += size;
  }
  return out;
}

export type RerankDocumentSource = {
  title: string | null | undefined;
  /** The passage window the model would be shown, already cleaned. */
  passage: string | null | undefined;
};

/**
 * The text Cohere ranks: the headline and the same head-of-body passage the
 * model would receive, capped in bytes. A row with no stored body is still
 * ranked on its headline — and is marked, because a headline that ranks well
 * still cannot support a claim.
 */
export function rerankDocument(source: RerankDocumentSource): { text: string; headlineOnly: boolean } {
  const title = (source.title ?? '').trim();
  const passage = (source.passage ?? '').trim();
  const joined = [title, passage].filter(Boolean).join('\n');
  const text = truncateUtf8(joined || '[no stored title or text]', HARNESS_LIMITS.maxDocumentBytes);
  return { text, headlineOnly: passage.length === 0 };
}

/**
 * Query text. K1 sends the message alone; K2 prefixes the previous user
 * question, which is how a follow-up such as "Which publication reported
 * that?" would carry any meaning to a reranker at all.
 */
export function rerankQuery(message: string, previousUserQuestion?: string): string {
  return previousUserQuestion ? `${previousUserQuestion}\n${message}` : message;
}

export class RequestInvalidError extends Error {
  constructor(reason: string) { super(`REQUEST_INVALID: ${reason}`); }
}

/**
 * Builds the Rerank request in the shape of the AWS "Use a reranker model"
 * example, and validates it against documented and harness limits BEFORE it
 * can be sent. A request that fails here never reaches the network.
 */
export function buildRerankInput(query: string, documents: string[], modelArn: string = MODEL_ARN): RerankCommandInput {
  if (query.length < API_LIMITS.textMinChars || query.length > API_LIMITS.textMaxChars) throw new RequestInvalidError('query length outside 1..32000 characters');
  if (utf8Bytes(query) > HARNESS_LIMITS.maxQueryBytes) throw new RequestInvalidError(`query exceeds ${HARNESS_LIMITS.maxQueryBytes} bytes`);
  if (documents.length < API_LIMITS.sourcesMin) throw new RequestInvalidError('no documents');
  if (documents.length > Math.min(API_LIMITS.sourcesMax, HARNESS_LIMITS.maxSources)) throw new RequestInvalidError(`more than ${HARNESS_LIMITS.maxSources} documents`);
  documents.forEach((doc, i) => {
    if (doc.length < API_LIMITS.textMinChars || doc.length > API_LIMITS.textMaxChars) throw new RequestInvalidError(`document ${i} length outside 1..32000 characters`);
    if (utf8Bytes(doc) > HARNESS_LIMITS.maxDocumentBytes) throw new RequestInvalidError(`document ${i} exceeds ${HARNESS_LIMITS.maxDocumentBytes} bytes`);
  });
  return {
    queries: [{ type: 'TEXT', textQuery: { text: query } }],
    sources: documents.map((text) => ({
      type: 'INLINE',
      inlineDocumentSource: { type: 'TEXT', textDocument: { text } },
    })),
    rerankingConfiguration: {
      type: 'BEDROCK_RERANKING_MODEL',
      bedrockRerankingConfiguration: {
        modelConfiguration: { modelArn },
        // Every document is scored, so the whole pool can be ordered before the
        // cut. No nextToken is ever sent: a paginated response is treated as
        // malformed rather than followed with a second, billable call.
        numberOfResults: documents.length,
      },
    },
  };
}
