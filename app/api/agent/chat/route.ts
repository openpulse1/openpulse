import { NextRequest } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { buildAgentContext, loadClientMemory, loadSessionHistory, saveAgentSession, updateClientPreferences } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { callGroq, GROQ_MODEL, isRetryableGroqError } from '@/lib/ai/groq';
import { callGemini, GEMINI_MODEL, isRetryableGeminiError } from '@/lib/ai/gemini';
import { CANONICAL_KNOWLEDGE_SOURCE_TITLES } from '@/lib/knowledge/search';
import { agentErrorResponse, parseChatRequest, readLimitedJsonBody } from '@/lib/ai/agent-request';
import { acquirePaidUsage, releasePaidUsage } from '@/lib/redis/paid-usage-guard';
export const maxDuration = 300;

type ProviderErrorShape = {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  error?: {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };
};

function extractMemories(text: string): Array<{ key: string; value: string }> {
  const pattern = /\[REMEMBER:([^=]+)=([^\]]+)\]/g;
  const memories: Array<{ key: string; value: string }> = [];
  let match;
  while ((match = pattern.exec(text)) !== null) {
    memories.push({ key: match[1].trim(), value: match[2].trim() });
  }
  return memories;
}

function stripMemoryNotation(text: string): string {
  return text
    .replace(/\[REMEMBER:[^\]]*\]/gi, '')
    .replace(/\[No memorable fact shared\]/gi, '')
    .replace(/\[MEMORY:[^\]]*\]/gi, '')
    .replace(/\[CLIENT:[^\]]*\]/gi, '')
    .replace(/\[FORGET:[^\]]*\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function userRequestedEvidenceDetail(queryText: string): boolean {
  return /\b(confidence|sources?|evidence|citations?|references?|retrieval|debug|audit trail|show\s+me\s+your\s+confidence)\b/i.test(queryText);
}

function normalizeKnowledgeSourceTitlesInText(text: string): string {
  let output = text;
  for (const title of CANONICAL_KNOWLEDGE_SOURCE_TITLES) {
    const titlePattern = escapeRegExp(title);
    output = output.replace(new RegExp(`${titlePattern}\\s*\\([^\\n)]*\\)`, 'gi'), title);
  }
  return output;
}

function formatAgentResponseForDisplay(text: string, queryText: string): string {
  const wantsEvidenceDetail = userRequestedEvidenceDetail(queryText);
  let output = normalizeKnowledgeSourceTitlesInText(text)
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^[ \t]*\*\s+/gm, '- ');

  if (!wantsEvidenceDetail) {
    output = output
      .split('\n')
      .filter((line) => {
        const trimmed = line.trim();
        if (/^confidence\s*:/i.test(trimmed)) return false;
        if (/^evidence from openpulse\s*:?$/i.test(trimmed)) return false;
        if (/^(similarity|retrieval method|retrieval_method|score)\s*:/i.test(trimmed)) return false;
        return true;
      })
      .join('\n')
      .replace(/\b(similarity|confidence)\s*(?:[:=]\s*)?\d+(?:\.\d+)?%/gi, '');
  }

  return output.replace(/\n{3,}/g, '\n\n').trim();
}

function detectQueryType(query: string): string {
  const q = query.toLowerCase();
  if (q.includes('sentiment') || q.includes('score')) return 'sentiment';
  if (q.includes('narrative') || q.includes('story')) return 'narrative';
  if (q.includes('compar') || q.includes('vs') || q.includes('versus')) return 'comparison';
  if (q.includes('brief') || q.includes('summary') || q.includes('overview')) return 'brief';
  return 'retrieval';
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

type StatusOrCode = string | number | null;

function toStatusOrCode(value: unknown): StatusOrCode {
  if (typeof value === 'number' || typeof value === 'string') return value;
  return null;
}

function providerStatus(err: unknown): string | number | null {
  if (!err || typeof err !== 'object') return null;
  const shape = err as ProviderErrorShape;
  return (
    toStatusOrCode(shape.status) ??
    toStatusOrCode(shape.statusCode) ??
    toStatusOrCode(shape.error?.status) ??
    toStatusOrCode(shape.error?.statusCode) ??
    null
  );
}

function providerCode(err: unknown): string | number | null {
  if (!err || typeof err !== 'object') return null;
  const shape = err as ProviderErrorShape;
  return toStatusOrCode(shape.code) ?? toStatusOrCode(shape.error?.code) ?? null;
}

function isRateLimitError(err: unknown): boolean {
  const status = providerStatus(err);
  const code = providerCode(err);
  const message = err instanceof Error ? err.message : String(err);
  return status === 429 || status === '429' || code === 429 || code === '429' || /rate.?limit|too many requests|quota/i.test(message);
}

function logAgentFailure(layer: string, err: unknown) {
  console.error('[agent/chat] failed', {
    layer,
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
}

function logProviderFailure(provider: string, err: unknown) {
  console.error('[agent/provider] failure', {
    provider,
    error_name: err instanceof Error ? err.name : typeof err,
    error_message: err instanceof Error ? err.message : String(err),
    status: providerStatus(err),
    code: providerCode(err),
  });
}

type QueryIntent =
  | 'greeting'
  | 'vague_or_empty'
  | 'intelligence_query'
  | 'morning_brief_request'
  | 'help_request';

function normalizeIntentText(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[?!.,]+/g, '')
    .replace(/\s+/g, ' ');
}

function hasEntityLookupIntent(normalized: string): boolean {
  const lookupPrefixes = [
    'what do you know about ',
    'tell me about ',
    'who is ',
    'what is ',
    'coverage on ',
    'latest on ',
    'explain ',
  ];

  if (lookupPrefixes.some((prefix) => normalized.startsWith(prefix) && normalized.slice(prefix.length).trim().length > 0)) {
    return true;
  }

  return (
    /^compare\s+\S+/.test(normalized) ||
    /^relationship between\s+\S+/.test(normalized) ||
    /^how is\s+\S+\s+connected to\s+\S+/.test(normalized)
  );
}

function classifyQueryIntent(message: string): QueryIntent {
  const normalized = normalizeIntentText(message);

  if (!normalized) return 'vague_or_empty';

  if (
    normalized.includes('morning brief') ||
    normalized.includes('intelligence brief') ||
    normalized.includes('brief me') ||
    normalized.includes('give me my intelligence brief')
  ) {
    return 'morning_brief_request';
  }

  if (
    normalized.includes('what can you do') ||
    normalized.includes('how do i use this') ||
    normalized === 'help' ||
    normalized.includes('help me') ||
    normalized.includes('show me examples')
  ) {
    return 'help_request';
  }

  if (hasEntityLookupIntent(normalized)) {
    return 'intelligence_query';
  }

  const greetings = new Set([
    'hi',
    'hello',
    'hey',
    'good morning',
    'good evening',
    'molo',
    'how are you',
  ]);
  if (greetings.has(normalized)) return 'greeting';

  const vague = new Set([
    'ok',
    'okay',
    'yes',
    'yeah',
    'yep',
    'what',
    'tell me',
    'news',
    'politics',
  ]);
  if (vague.has(normalized)) return 'vague_or_empty';

  return 'intelligence_query';
}

function responseForIntent(intent: QueryIntent): string | null {
  if (intent === 'greeting') {
    return "I'm online. Ask me about current narratives, entity risk, coalition shifts, alerts, or the latest political developments from OpenPulse data.";
  }

  if (intent === 'vague_or_empty') {
    return 'Give me a specific intelligence question. Try: "Which alerts fired in the last 24 hours?", "What narrative shifts occurred in the last 7 days?", or "What is happening in KwaZulu-Natal politics?"';
  }

  if (intent === 'help_request') {
    return 'Ask me for current OpenPulse reads: entity risk, recent alerts, narrative shifts, coalition movement, latest feed stories, or a morning brief.';
  }

  return null;
}

export async function POST(request: NextRequest) {
  let client: CurrentClient;
  try {
    client = await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  // Size and schema validation run before the usage guard. A malformed or
  // oversized request costs nothing to reject and must not consume paid
  // allowance, so it is never counted against the caller's limits.
  const bodyRead = await readLimitedJsonBody(request);
  if (!bodyRead.ok) {
    return agentErrorResponse(bodyRead.status, bodyRead.error);
  }

  const validated = parseChatRequest(bodyRead.value);
  if (!validated.ok) {
    return agentErrorResponse(validated.status, validated.error, { details: validated.details });
  }

  const {
    message,
    session_id,
    request_type,
    conversation_history,
    articleId,
  } = validated.value;

  const clientId = client.id;
  const messageText = message.trim();
  const pinnedArticleId = articleId;
  const intent = classifyQueryIntent(messageText);
  const deterministicResponse = responseForIntent(intent);

  // Deterministic replies are produced locally and never reach a paid provider,
  // so they must not consume daily or concurrency allowance.
  if (deterministicResponse) {
    return streamBufferedResponse(
      deterministicResponse,
      deterministicResponse,
      clientId,
      messageText || '(empty)',
      'deterministic-intent',
      session_id
    );
  }

  // Fail-closed: acquired before any context building or provider call, so a
  // Redis outage or an exhausted limit cannot result in spend.
  const lease = await acquirePaidUsage({
    userId: client.userId,
    clientId,
    plan: client.plan,
  });

  if (!lease.ok) {
    if (lease.status === 429) {
      return agentErrorResponse(429, lease.error, undefined, {
        'Retry-After': String(lease.retryAfterSeconds),
      });
    }
    return agentErrorResponse(503, lease.error);
  }

  try {
    const effectiveRequestType = intent === 'morning_brief_request' ? 'morning_brief' : request_type;

    let context: Awaited<ReturnType<typeof buildAgentContext>>;
    try {
      context = await buildAgentContext(clientId, messageText, undefined, { pinnedArticleId });
    } catch (err) {
      logAgentFailure('context', err);
      throw err;
    }

    let db: ReturnType<typeof createServiceClient> | null;
    try {
      db = createServiceClient();
    } catch (err) {
      console.error('[agent/chat] createServiceClient failed:', err);
      db = null;
    }

    let memoryContext = '';
    try {
      if (db) memoryContext = await loadClientMemory(clientId, db);
    } catch (err) {
      console.error('[agent/chat] loadClientMemory failed:', err);
      memoryContext = '';
    }

    let sessionHistory: Array<{ role: string; content: string }> = [];
    try {
      if (db && session_id) {
        sessionHistory = await loadSessionHistory(clientId, session_id, db);
      }
    } catch (err) {
      console.error('[agent/chat] loadSessionHistory failed:', err);
      sessionHistory = [];
    }

    let systemPrompt: string;
    try {
      const baseSystemPrompt = buildSystemPrompt(context, [], effectiveRequestType);
      systemPrompt = baseSystemPrompt + memoryContext;
    } catch (err) {
      logAgentFailure('prompt', err);
      systemPrompt = `You are OpenPulse, a South African public sentiment intelligence agent. Today is ${new Date().toISOString().split('T')[0]}. Answer the user's question about South African politics to the best of your ability. If you lack data, say so.`;
    }

    systemPrompt += `\n\nIMPORTANT: Never include notation tags like [REMEMBER: ...], [MEMORY: ...], [No memorable fact shared], or any bracketed system instructions in your visible response. These are internal only and must never appear in output.

VISIBLE RESPONSE STYLE:
- Do not use markdown bold with **double stars**.
- Do not use asterisks for bullets; use hyphen bullets only when a list helps.
- Do not use ### markdown headings.
- Do not show confidence labels, percentages, similarity values, retrieval methods, or scoring metadata unless the user explicitly asks for confidence or retrieval detail.
- Do not output a separate "Evidence from OpenPulse:" section unless the user explicitly asks for sources or evidence.
- Keep citations light and do not show split file names.

HARD RULES — NEVER say these things to a user:
- Never mention "data pipeline", "ingestion", "circuit breaker", "active feeds", "feed status"
- Never say "I cannot determine" or "data is unavailable" or "verify pipeline integrity"
- Never expose infrastructure state to the user
- If you have limited but relevant OpenPulse evidence, say: "Coverage on this is thin right now — here's what I have:" then cite the supporting evidence.
- For document, legal, governance, manifesto, report, or policy questions with KNOWLEDGE BASE evidence, answer from the document and do not use "coverage is thin" language.
- If there is no supporting OpenPulse evidence, say exactly: "Insufficient OpenPulse context to answer this question."
- Only give analysis supported by the retrieved OpenPulse context.
- If context shows 0 current articles, use entity registry, historical articles, alerts, narratives, or knowledge base only if those sections contain relevant evidence.`;

    const isDocumentGroundedQuery = Boolean(context.is_document_grounded_query);
    const hasKnowledgeBaseEvidence = Boolean(context.has_knowledge_base_evidence);
    const messages = isDocumentGroundedQuery && hasKnowledgeBaseEvidence
      ? [{ role: 'user' as const, content: messageText }]
      : [
        ...sessionHistory.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        ...conversation_history.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user' as const, content: messageText },
      ];

    const userMessageText = messages.map((m) => `${m.role}: ${m.content}`).join('\n');
    const finalEstimatedTokens = estimateTokens(systemPrompt) + estimateTokens(userMessageText);
    console.log('[agent/chat] prompt diagnostics', {
      isDocumentGroundedQuery,
      hasKnowledgeBaseEvidence,
      knowledge_chunk_count: context.knowledge_chunks?.length ?? 0,
      final_estimated_tokens: finalEstimatedTokens,
    });

    let responseText: string;
    let modelUsed = GEMINI_MODEL;
    try {
      console.log('[agent/provider] selected', { provider: 'gemini', model: GEMINI_MODEL });
      responseText = await callGemini(systemPrompt, userMessageText);
    } catch (geminiError) {
      logProviderFailure('gemini', geminiError);
      if (isRetryableGeminiError(geminiError)) {
        console.error('[agent/provider] Gemini failed, trying Groq fallback', {
          message: geminiError instanceof Error ? geminiError.message : String(geminiError),
          status: providerStatus(geminiError),
          code: providerCode(geminiError),
        });
        try {
          modelUsed = GROQ_MODEL;
          console.log('[agent/provider] selected', { provider: 'groq', model: GROQ_MODEL, fallback_for: 'gemini' });
          responseText = await callGroq(systemPrompt, userMessageText);
        } catch (groqError) {
          logProviderFailure('groq', groqError);
          if (isRateLimitError(groqError)) {
            responseText = 'PULSE is temporarily rate-limited after the primary provider failed. Please try again shortly.';
          } else if (isRetryableGroqError(groqError)) {
            responseText = "PULSE is having a temporary provider issue. Please try again in a moment.";
          } else {
            responseText = "PULSE could not complete the answer from the available model providers. Please try again in a moment.";
          }
        }
      } else {
        responseText = "PULSE could not complete the answer from the primary model provider. Please try again in a moment.";
      }
    }

    const fullText = formatAgentResponseForDisplay(stripMemoryNotation(responseText), messageText);
    return streamBufferedResponse(fullText, responseText, clientId, messageText, modelUsed, session_id);

  } catch (err: unknown) {
    logAgentFailure('top-level', err);
    const encoder = new TextEncoder();
    const fallbackStream = new ReadableStream({
      start(controller) {
        const msg = "I'm having trouble accessing the data right now. Please try again.";
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text: msg })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: 0 })}\n\n`));
        controller.close();
      },
    });
    return new Response(fallbackStream, {
      headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
    });
  } finally {
    // Released on success, context failure, provider failure and response
    // construction failure alike. The SSE body is fully buffered before the
    // Response is built, so the lease is not needed for delivery.
    await releasePaidUsage({ userId: client.userId, clientId, token: lease.token });
  }
}

// Buffer full response (provider calls are non-streaming and post-processing
// is whole-text), then emit paced word-group SSE events for incremental display
const STREAM_WORDS_PER_CHUNK = 5;
const STREAM_CHUNK_DELAY_MS = 24;
const STREAM_MAX_PACING_MS = 4000;

function chunkByWords(text: string, wordsPerChunk: number): string[] {
  const parts = text.split(/(\s+)/);
  const chunks: string[] = [];
  let current = '';
  let words = 0;
  for (const part of parts) {
    current += part;
    if (part.trim()) words++;
    if (words >= wordsPerChunk) {
      chunks.push(current);
      current = '';
      words = 0;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// rawText is the pre-stripMemoryNotation model output; memory extraction must
// see it because [REMEMBER: ...] tags are removed from fullText before display
function streamBufferedResponse(
  fullText: string,
  rawText: string,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Response {
  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    async start(controller) {
      const chunks = chunkByWords(fullText, STREAM_WORDS_PER_CHUNK);
      const delayMs = chunks.length > 1
        ? Math.min(STREAM_CHUNK_DELAY_MS, Math.floor(STREAM_MAX_PACING_MS / chunks.length))
        : 0;
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text: chunk })}\n\n`));
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: 0 })}\n\n`));
      controller.close();
      logQuery(clientId, queryText, fullText, rawText, 0, modelUsed, sessionId);
    },
  });

  return new Response(readable, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    },
  });
}

function logQuery(
  clientId: string,
  queryText: string,
  fullText: string,
  rawText: string,
  tokensUsed: number,
  modelUsed: string,
  sessionId?: string
) {
  ;(async () => {
    try {
      const db = createServiceClient();

      try {
        await db.from('agent_queries').insert({
          client_id: clientId,
          query_text: queryText,
          response_preview: fullText.slice(0, 500),
          tokens_used: tokensUsed,
          model_used: modelUsed,
          web_search_used: false,
        });
      } catch { /* non-fatal */ }

      try {
        const detectedEntities = extractEntityNames(queryText);
        await db.from('agent_query_log').insert({
          client_id: clientId,
          query: queryText,
          query_type: detectQueryType(queryText),
          entities_referenced: detectedEntities,
        });
      } catch { /* non-fatal */ }

      try {
        if (sessionId) {
          await saveAgentSession(clientId, sessionId, [
            { role: 'user', content: queryText },
            { role: 'assistant', content: fullText.slice(0, 2000) },
          ], db);
        }
      } catch { /* non-fatal */ }

      try {
        await updateClientPreferences(clientId, queryText, extractEntityNames(queryText), db);
      } catch { /* non-fatal */ }

      try {
        const memories = extractMemories(rawText);
        for (const mem of memories) {
          await db.from('client_memory').upsert({
            client_id: clientId,
            memory_key: mem.key,
            memory_value: mem.value,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'client_id,memory_key' });
        }
      } catch { /* non-fatal */ }
    } catch (err) {
      console.error('[agent/chat] Post-response memory save failed:', err);
    }
  })();
}

function extractEntityNames(text: string): string[] {
  const knownEntities = [
    'ANC', 'DA', 'EFF', 'MK Party', 'ActionSA', 'IFP', 'PA',
    'FF+', 'Rise Mzansi', 'ATM', 'NFP', 'UDM', 'Patriotic Alliance',
    'Ramaphosa', 'Steenhuisen', 'Malema', 'Zuma',
  ];
  const lower = text.toLowerCase();
  return knownEntities.filter((e) => lower.includes(e.toLowerCase()));
}
