import { z } from 'zod';

/**
 * Request-surface hardening for the paid-provider agent routes.
 *
 * Two jobs, both of which must happen before a single cent is spent:
 *   1. Bound how many bytes we are willing to read at all.
 *   2. Bound what those bytes are allowed to say.
 *
 * The byte limit is enforced incrementally rather than by trusting
 * Content-Length, because a chunked/streamed body can omit or understate it.
 */

export const MAX_CHAT_BODY_BYTES = 32 * 1024;
export const MAX_MESSAGE_CHARS = 4_000;
export const MAX_HISTORY_ENTRIES = 20;
export const MAX_HISTORY_ENTRY_CHARS = 4_000;
export const MAX_HISTORY_TOTAL_CHARS = 24_000;
export const MAX_SESSION_ID_CHARS = 128;

export const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
/** Unchanged from the previous inline check in app/api/agent/chat/route.ts. */
export const ARTICLE_ID_PATTERN = /^[a-zA-Z0-9-]{8,80}$/;

export type BodyReadResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 413; error: 'REQUEST_TOO_LARGE' }
  | { ok: false; status: 400; error: 'INVALID_JSON' };

type BodyBearingRequest = {
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Reads at most MAX_CHAT_BODY_BYTES from the request body.
 *
 * An oversized Content-Length is rejected without reading anything. A body that
 * lies about (or omits) its length is still rejected the moment the accumulated
 * chunks cross the limit, so splitting a large payload into many small frames
 * buys an attacker nothing.
 */
type DrainResult =
  | { status: 'ok'; bytes: Uint8Array }
  | { status: 'too_large' }
  | { status: 'stream_error' };

/** Drains the stream, aborting the moment the accumulated size crosses the cap. */
async function drainWithLimit(
  body: ReadableStream<Uint8Array>,
  maxBytes: number
): Promise<DrainResult> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => { /* already failing; nothing to salvage */ });
        return { status: 'too_large' };
      }
      chunks.push(value);
    }
  } catch {
    return { status: 'stream_error' };
  } finally {
    reader.releaseLock?.();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { status: 'ok', bytes };
}

function declaredLengthExceeds(request: BodyBearingRequest, maxBytes: number): boolean {
  const declared = request.headers.get('content-length');
  if (declared === null) return false;
  const declaredBytes = Number(declared);
  return Number.isFinite(declaredBytes) && declaredBytes > maxBytes;
}

export async function readLimitedJsonBody(
  request: BodyBearingRequest,
  maxBytes: number = MAX_CHAT_BODY_BYTES
): Promise<BodyReadResult> {
  if (declaredLengthExceeds(request, maxBytes)) {
    return { ok: false, status: 413, error: 'REQUEST_TOO_LARGE' };
  }

  const body = request.body;
  if (!body) {
    return { ok: false, status: 400, error: 'INVALID_JSON' };
  }

  const drained = await drainWithLimit(body, maxBytes);
  if (drained.status === 'too_large') {
    return { ok: false, status: 413, error: 'REQUEST_TOO_LARGE' };
  }
  if (drained.status === 'stream_error') {
    return { ok: false, status: 400, error: 'INVALID_JSON' };
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(drained.bytes);
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: 'INVALID_JSON' };
  }
}

const historyEntrySchema = z.object({
  role: z.enum(['user', 'assistant']),
  content: z.string().min(1).max(MAX_HISTORY_ENTRY_CHARS),
});

export const chatRequestSchema = z.object({
  message: z.string().min(1).max(MAX_MESSAGE_CHARS),
  session_id: z.string().min(1).max(MAX_SESSION_ID_CHARS).regex(SESSION_ID_PATTERN).optional(),
  request_type: z.enum(['query', 'morning_brief', 'weekly_summary']).default('query'),
  conversation_history: z
    .array(historyEntrySchema)
    .max(MAX_HISTORY_ENTRIES)
    .default([])
    // Twenty entries of 4,000 chars each would still be 80,000 characters of
    // attacker-chosen context, so cap the combined size as well as each entry.
    .refine(
      (entries) => entries.reduce((sum, entry) => sum + entry.content.length, 0) <= MAX_HISTORY_TOTAL_CHARS,
      { message: `combined conversation_history content exceeds ${MAX_HISTORY_TOTAL_CHARS} characters` }
    ),
  articleId: z.string().trim().regex(ARTICLE_ID_PATTERN).optional(),
});

export type ChatRequest = z.infer<typeof chatRequestSchema>;

export type ChatRequestValidation =
  | { ok: true; value: ChatRequest }
  | { ok: false; status: 400; error: 'INVALID_REQUEST'; details: string[] };

/** Details are field paths only — never the rejected values, which are attacker
 *  controlled and would end up in logs and client error surfaces. */
export function parseChatRequest(input: unknown): ChatRequestValidation {
  const parsed = chatRequestSchema.safeParse(input);
  if (parsed.success) {
    return { ok: true, value: parsed.data };
  }

  const details = Array.from(
    new Set(parsed.error.issues.map((issue) => (issue.path.length ? issue.path.join('.') : '(root)')))
  ).sort();

  return { ok: false, status: 400, error: 'INVALID_REQUEST', details };
}

export function agentErrorResponse(
  status: number,
  error: string,
  extra?: Record<string, unknown>,
  headers?: Record<string, string>
): Response {
  return new Response(JSON.stringify({ error, ...(extra ?? {}) }), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}
