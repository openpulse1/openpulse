import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { buildAgentContext, loadClientMemory, loadAgentSession, appendAgentSession, updateClientPreferences } from '@/lib/ai/agent-context';
import { buildSystemPrompt, wrapUntrustedContext, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';
import { CANONICAL_KNOWLEDGE_SOURCE_TITLES } from '@/lib/knowledge/search';
import { agentErrorResponse, parseChatRequest, readLimitedJsonBody } from '@/lib/ai/agent-request';
import { persistGroundedMemories } from '@/lib/ai/agent-data-lifecycle';
import { acquirePaidUsage, releasePaidUsage } from '@/lib/redis/paid-usage-guard';
export const maxDuration = 300;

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

/** Non-evidence material must be bounded too. Memory reaches the system prompt
 *  and is therefore beyond the reach of history shedding, so an unbounded
 *  profile could breach the final ceiling on its own. Truncation is visible in
 *  the text rather than silent. */
const MAX_MEMORY_CHARS = 4_000;

function boundMemory(memory: string): string {
  if (memory.length <= MAX_MEMORY_CHARS) return memory;
  return `${memory.slice(0, MAX_MEMORY_CHARS)}\n[profile truncated to fit the request budget]`;
}

/** Appended to every system prompt. Hoisted so its size can be counted
 *  toward the final assembled-input budget before the prompt is built. */
const RESPONSE_STYLE_INSTRUCTIONS = `\n\nIMPORTANT: Never include notation tags like [REMEMBER: ...], [MEMORY: ...], [No memorable fact shared], or any bracketed system instructions in your visible response. These are internal only and must never appear in output.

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

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function logAgentFailure(layer: string, err: unknown) {
  console.error('[agent/chat] failed', {
    layer,
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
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

  // One identity per POST invocation, generated BEFORE the deterministic/
  // provider branch so both paths persist under the same rules. Retrying
  // persistence within THIS invocation is idempotent; two separate requests —
  // including two identically worded greetings — carry different identities and
  // are both retained.
  //
  // BOUNDARY: this identifies the invocation, not the HTTP exchange. A client
  // that retries the POST produces a new invocation with a new identity, and
  // that retry WILL be stored as a second exchange. Deduplicating across HTTP
  // retries would need a caller-supplied idempotency key; none is added here.
  const exchangeId = randomUUID();

  /**
   * Creates the persistence client without ever costing a locally generated
   * reply. Two rules:
   *   - No session id means nothing to persist, so no client is created at all.
   *   - Construction can THROW when configuration is missing (for example
   *     `supabaseUrl is required`), and that must degrade to "no client"
   *     rather than escape and turn a ready answer into a 500.
   * Only the error's name is recorded; a raw exception can carry configuration
   * detail and never reaches the log.
   */
  const persistenceClientFor = (
    sessionId: string | undefined
  ): ReturnType<typeof createServiceClient> | null => {
    if (!sessionId) return null;
    try {
      return createServiceClient();
    } catch (err) {
      console.error('[agent/chat] persistence client unavailable', {
        code: err instanceof Error ? err.name : 'unknown',
      });
      return null;
    }
  };

  /** Shared persistence reporting, so a deterministic reply is accounted for
   *  exactly like a generated one — including an indeterminate timeout. */
  const persistExchange = async (
    db: ReturnType<typeof createServiceClient> | null,
    userText: string,
    assistantText: string,
    deterministic: boolean,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    let state: 'saved' | 'not_saved' | 'indeterminate' | 'no_session' | 'no_client' = 'no_session';
    let failureCode: string | null = null;
    if (session_id) {
      if (!db) {
        // The reply is already generated and is still delivered; only the
        // record of it is lost, and that is said plainly rather than implied.
        state = 'no_client';
      } else {
        const outcome = await appendAgentSession(clientId, session_id, [
          { role: 'user', content: userText },
          { role: 'assistant', content: assistantText },
        ], db, { exchangeId });
        if (outcome.ok) state = 'saved';
        else {
          failureCode = outcome.code;
          state = outcome.code === 'timeout' ? 'indeterminate' : 'not_saved';
        }
      }
    }
    console.log('[agent/chat] session persistence', {
      session_present: Boolean(session_id),
      deterministic,
      saved: state === 'saved',
      state,
      failure_code: failureCode,
      ...extra,
    });
  };

  // Deterministic replies are produced locally and never reach a paid provider,
  // so they must not consume daily or concurrency allowance.
  if (deterministicResponse) {
    // A greeting is still a completed exchange, and a user may follow up on it,
    // so it is persisted on the same awaited path as any other answer. A
    // service client that cannot be created costs the RECORD, never the reply.
    await persistExchange(
      persistenceClientFor(session_id), messageText || '(empty)', deterministicResponse, true,
    );
    return streamBufferedResponse(
      deterministicResponse,
      deterministicResponse,
      clientId,
      messageText || '(empty)',
      'deterministic-intent',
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
    const started = Date.now();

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
      console.error('[agent/chat] createServiceClient failed', {
        code: err instanceof Error ? err.name : 'unknown',
      });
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
    // A failed read is NOT an empty conversation. Answering continues either
    // way, but the two are recorded differently so a broken read is visible
    // instead of looking like a new session.
    let historyUnavailable = false;
    let sessionLoadMs = 0;
    if (db && session_id) {
      const loadStart = Date.now();
      const loaded = await loadAgentSession(clientId, session_id, db);
      sessionLoadMs = Date.now() - loadStart;
      sessionHistory = loaded.messages;
      historyUnavailable = loaded.unavailable;
    }

    const isDocumentGroundedQuery = Boolean(context.is_document_grounded_query);
    const hasKnowledgeBaseEvidence = Boolean(context.has_knowledge_base_evidence);
    const messages = isDocumentGroundedQuery && hasKnowledgeBaseEvidence
      ? [{ role: 'user' as const, content: messageText }]
      : [
        ...sessionHistory.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
        ...conversation_history.map((m) => ({ role: m.role, content: m.content })),
        { role: 'user' as const, content: messageText },
      ];

    const renderMessages = (list: Array<{ role: string; content: string }>): string =>
      list.map((m) => `${m.role}: ${m.content}`).join('\n');

    const boundedMemory = boundMemory(memoryContext);

    /** Builds the exact system string for a given conversation size, so the
     *  evidence allocation is decided against the request that will actually be
     *  sent rather than against a larger one that was later trimmed away. */
    const buildPromptFor = (conversationChars: number): string => {
      const extraInputChars =
        boundedMemory.length + RESPONSE_STYLE_INSTRUCTIONS.length + conversationChars;
      let base: string;
      try {
        base = buildSystemPrompt(context, [], effectiveRequestType, extraInputChars)
          + wrapUntrustedContext('CLIENT_INTELLIGENCE_PROFILE', boundedMemory);
      } catch (err) {
        logAgentFailure('prompt', err);
        base = `You are OpenPulse, a South African public sentiment intelligence agent. Today is ${new Date().toISOString().split('T')[0]}. Answer the user's question about South African politics to the best of your ability. If you lack data, say so.`;
      }
      return base + RESPONSE_STYLE_INSTRUCTIONS;
    };

    // Final ceiling, enforced on the EXACT strings handed to the provider.
    //
    // History is shed oldest-first and the prompt is REBUILT each time, so
    // evidence space given up to accommodate history is returned once that
    // history is gone. Sacrificing the decisive excerpt for a conversation turn
    // that is then discarded would be the worst of both.
    //
    // The current question and the response/security instructions are never
    // dropped. All figures are characters/4 ESTIMATES — not tokenizer counts,
    // not a currency limit.
    let trimmedMessages = messages;
    let userMessageText = renderMessages(trimmedMessages);
    let systemPrompt = buildPromptFor(userMessageText.length);
    let historyDroppedForBudget = 0;
    const overCeiling = () =>
      estimateTokens(systemPrompt) + estimateTokens(userMessageText) > FINAL_INPUT_TOKEN_BUDGET;

    while (overCeiling() && trimmedMessages.length > 1) {
      trimmedMessages = trimmedMessages.slice(1);
      historyDroppedForBudget += 1;
      userMessageText = renderMessages(trimmedMessages);
      systemPrompt = buildPromptFor(userMessageText.length);
    }

    const finalEstimatedTokens = estimateTokens(systemPrompt) + estimateTokens(userMessageText);
    console.log('[agent/chat] prompt diagnostics', {
      isDocumentGroundedQuery,
      hasKnowledgeBaseEvidence,
      knowledge_chunk_count: context.knowledge_chunks?.length ?? 0,
      final_estimated_tokens: finalEstimatedTokens,
      final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
      history_dropped_for_budget: historyDroppedForBudget,
    });

    // Controlled failure. Everything droppable has been dropped and the request
    // is still over the ceiling — the remainder is the question, the security
    // instructions and evidence that trimming could not reduce further. Neither
    // answer provider is called: an oversized request is refused here rather
    // than sent and charged for, or silently truncated by a provider.
    if (finalEstimatedTokens > FINAL_INPUT_TOKEN_BUDGET) {
      console.error('[agent/chat] refusing oversized request before generation', {
        final_estimated_tokens: finalEstimatedTokens,
        final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
        history_dropped_for_budget: historyDroppedForBudget,
      });
      return agentErrorResponse(413, 'REQUEST_CONTEXT_TOO_LARGE', {
        final_estimated_tokens: finalEstimatedTokens,
        final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
        estimate_basis: 'characters/4, not a tokenizer count',
      });
    }

    const contextReady = Date.now();
    const generation = await generatePulseAnswer(systemPrompt, userMessageText);
    const generationMs = Date.now() - contextReady;
    const responseText = generation.text;
    const modelUsed = generation.model;

    const fullText = formatAgentResponseForDisplay(stripMemoryNotation(responseText), messageText);

    // Conversation persistence is ESSENTIAL and is awaited here, before the
    // response is constructed, because an immediate follow-up would otherwise
    // race a write that had merely been scheduled.
    //
    // In production the session row was missing while the query row landed. The
    // demonstrated cause is that the write was not awaited at all. That the
    // invocation ENDED before the floating task ran remains a HYPOTHESIS,
    // consistent with the evidence but not established.
    //
    // Bounded: the write has per-operation and total deadlines, so a stalled
    // database cannot hold an answer the user has already paid for. A timeout
    // is INDETERMINATE — the write may have committed — and is reported that
    // way rather than as a failure to save.
    //
    // Optional work — usage logging, preferences, memory extraction — stays
    // non-blocking below, so it can never delay or fail an answer.
    const persistStart = Date.now();
    await persistExchange(db, messageText, fullText.slice(0, 2000), false, {
      history_loaded: sessionHistory.length,
      history_unavailable: historyUnavailable,
    });
    const persistenceMs = Date.now() - persistStart;

    console.info('[agent/chat] timing', {
      // These are NOT disjoint stages. context_ms is measured from the start of
      // the request and already CONTAINS session_load_ms, so the figures must
      // not be added together. context_ms is itself broken down, without
      // overlap, by [agent/context] context stage timings.
      context_ms: contextReady - started,
      session_load_ms: sessionLoadMs,
      generation_ms: generationMs,
      persistence_ms: persistenceMs,
      before_delivery_ms: Date.now() - started,
      model: generation.model,
    });

    return streamBufferedResponse(fullText, responseText, clientId, messageText, modelUsed, generation.tokensUsed);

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
  tokensUsed = 0,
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
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
      controller.close();
      logQuery(clientId, queryText, fullText, rawText, tokensUsed, modelUsed);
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
  modelUsed: string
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
        await updateClientPreferences(clientId, queryText, extractEntityNames(queryText), db);
      } catch { /* non-fatal */ }

      try {
        await persistGroundedMemories(db, clientId, rawText, queryText);
      } catch { /* non-fatal */ }
    } catch (err) {
      // Optional work only — the conversation itself is already persisted.
      console.error('[agent/chat] optional post-response work failed', {
        code: err instanceof Error ? err.name : 'unknown',
      });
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
