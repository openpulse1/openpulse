import { entityFirst, mode } from '@/lib/entities/m6/runtime';
import { NextRequest } from 'next/server';
import { randomUUID } from 'node:crypto';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import {
  buildAgentContext, loadClientMemory, loadAgentSession, appendAgentSession, updateClientPreferences,
  asksForOnePosition, resolveReference, positionClarification,
} from '@/lib/ai/agent-context';
import {
  buildSystemPrompt, entityEvidencePrompt, wrapUntrustedContext, FINAL_INPUT_TOKEN_BUDGET,
  type BuildSystemPromptOptions, type PromptEvidenceAccounting,
} from '@/lib/ai/agent-prompt';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';
import { RESPONSE_STYLE_INSTRUCTIONS, estimateTokens, stripMemoryNotation } from '@/lib/ai/agent-delivery';
import { CANONICAL_KNOWLEDGE_SOURCE_TITLES } from '@/lib/knowledge/search';
import { catalogueRequest, sharedCatalogueResponse } from '@/lib/knowledge/catalogue';
import { agentErrorResponse, parseChatRequest, readLimitedJsonBody } from '@/lib/ai/agent-request';
import { persistGroundedMemories } from '@/lib/ai/agent-data-lifecycle';
import { acquirePaidUsage, releasePaidUsage } from '@/lib/redis/paid-usage-guard';
import { appendEntityEvidenceWithPersonStatus, PERSON_EVIDENCE_UNAVAILABLE_NOTICE, startQueryEntityEvidence } from '@/lib/entities/runtime';
export const maxDuration = 300;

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

type ConversationMessage = { role: string; content: string };

/**
 * Earlier turns travel INSIDE a nonce-bounded block labelled as reference
 * material, and the current request follows it, outside, last.
 *
 * Sent as a flat "user:/assistant:" transcript, an earlier answer arrived in
 * the same channel as the question being asked, citations and all, and read
 * as corroboration of itself. Browser-supplied history is also caller
 * controlled, so it is untrusted by construction. A single-turn request is
 * sent exactly as before.
 */
function renderConversation(list: ConversationMessage[]): string {
  const current = list[list.length - 1]!;
  const prior = list.slice(0, -1);
  if (prior.length === 0) return `${current.role}: ${current.content}`;
  return 'PRIOR CONVERSATION (reference only: it resolves what the current request refers to and is not evidence):'
    + wrapUntrustedContext('PRIOR_CONVERSATION', prior.map((m) => `${m.role}: ${m.content}`).join('\n'))
    + `\n\nCURRENT REQUEST:\n${current.role}: ${current.content}`;
}

type BudgetAttempt = { system: string; user: string; evidence: PromptEvidenceAccounting | null };

/** True when `got` carries at least the evidence `base` does. A build that
 *  reported no accounting cannot be compared,
 *  so only the ceiling decides for it. */
function evidenceNotReduced(got: PromptEvidenceAccounting | null, base: PromptEvidenceAccounting | null | undefined): boolean {
  if (!got || !base) return true;
  return got.renderedPassages >= base.renderedPassages
    && got.renderedPassageChars >= base.renderedPassageChars
    && got.articles >= base.articles
    && got.supportingItems >= base.supportingItems
    && got.documentChunks >= base.documentChunks;
}

/**
 * How much conversation history a request keeps.
 *
 * The evidence builder trims to fit whatever conversation it is told about,
 * and the ceiling check used to run only afterwards. A long conversation
 * therefore fitted by costing the current question its passages, and was never
 * shed: the largest supported stored session left a reporting question with no
 * passage at all. History is now kept only while it both fits the ceiling AND
 * costs the question nothing it receives when asked alone. The oldest turns go
 * first, the prompt is rebuilt each time, and the question and the
 * response/security instructions are never dropped. All figures are
 * characters/4 ESTIMATES, not tokenizer counts.
 */
function selectConversationForBudget(
  messages: ConversationMessage[],
  attempt: (list: ConversationMessage[], quiet: boolean) => BudgetAttempt,
): { chosen: BudgetAttempt; dropped: number; reason: 'ceiling' | 'evidence' | null } {
  const lastIndex = messages.length - 1;
  const questionAlone = lastIndex > 0 ? attempt(messages.slice(lastIndex), true) : null;
  let dropped = 0;
  let reason: 'ceiling' | 'evidence' | null = null;
  for (; dropped < lastIndex; dropped += 1) {
    const candidate = attempt(messages.slice(dropped), true);
    const fits = estimateTokens(candidate.system) + estimateTokens(candidate.user) <= FINAL_INPUT_TOKEN_BUDGET;
    if (fits && evidenceNotReduced(candidate.evidence, questionAlone?.evidence)) break;
    if (dropped === 0) reason = fits ? 'evidence' : 'ceiling';
  }
  return { chosen: attempt(messages.slice(dropped), false), dropped, reason };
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

  type ServiceClient = ReturnType<typeof createServiceClient>;

  const openServiceClient = (): ServiceClient | null => {
    try {
      return createServiceClient();
    } catch (err) {
      console.error('[agent/chat] createServiceClient failed', {
        code: err instanceof Error ? err.name : 'unknown',
      });
      return null;
    }
  };

  /**
   * Earlier turns, in the order the model receives them: the tenant's stored
   * session first, then whatever the browser supplied. Read for the
   * server-derived client id only; a session id from the body can never reach
   * another tenant's row.
   *
   * A failed read is NOT an empty conversation. Answering continues either
   * way, but the two are recorded differently so a broken read is visible
   * instead of looking like a new session. A session with no client to read it
   * through was not read either, and is recorded the same way.
   *
   * History is sent on EVERY path. The document-grounded path used to drop it,
   * so "what does the manifesto say about that?" reached the model with no
   * "that" to resolve. Source restriction is the document instructions' job,
   * and those instructions now say how to treat earlier turns.
   *
   * RETRIEVAL is given the same list, because resolving the reference only
   * when the answer is written is too late: "What more about the first issue?"
   * was searched for as those words, so the passage that answers it was never
   * in the request. The context builder uses it to choose what to search for
   * and nothing else — it is not rendered, and it is not evidence.
   */
  const loadPriorTurns = async (db: ServiceClient | null) => {
    let sessionHistory: Array<{ role: string; content: string }> = [];
    let historyUnavailable = false;
    let sessionLoadMs = 0;
    if (db && session_id) {
      const loadStart = Date.now();
      const loaded = await loadAgentSession(clientId, session_id, db);
      sessionLoadMs = Date.now() - loadStart;
      sessionHistory = loaded.messages;
      historyUnavailable = loaded.unavailable;
    } else if (session_id) {
      historyUnavailable = true;
    }
    const priorTurns: ConversationMessage[] = [
      ...sessionHistory.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      ...conversation_history.map((m) => ({ role: m.role, content: m.content })),
    ].filter((m) => m.content.trim().length > 0);
    return { sessionHistory, historyUnavailable, sessionLoadMs, priorTurns };
  };

  type ConversationRead = {
    db: ServiceClient | null;
    turns: Awaited<ReturnType<typeof loadPriorTurns>>;
    /** When the read began, which is where the context timing starts. */
    startedAt: number;
  };

  const readConversation = async (): Promise<ConversationRead> => {
    const startedAt = Date.now();
    const db = openServiceClient();
    return { db, turns: await loadPriorTurns(db), startedAt };
  };

  /**
   * A request for ONE item of an earlier list, decided before the usage lease.
   *
   * When the item cannot be identified the reply is a fixed clarification
   * produced here, like the replies above, and it must not cost allowance:
   * releasing a lease frees only its concurrency slot, and the minute and daily
   * counts taken with it stay spent. The price is reading the session before
   * the lease — one read, where the replies above already write one without a
   * lease. Otherwise what was read is handed on, so the answer path does not
   * read it twice.
   */
  const readPositionBeforeLease = async (): Promise<Response | ConversationRead> => {
    const startedAt = Date.now();
    // No session means nothing to read or keep, so no client is opened for it
    // unless the request goes on to be answered.
    const sessionDb = session_id ? openServiceClient() : null;
    const turns = await loadPriorTurns(sessionDb);
    const resolution = resolveReference(messageText, turns.priorTurns, {
      historyUnavailable: turns.historyUnavailable,
    });
    if (resolution.kind !== 'position_unresolved') {
      return { db: session_id ? sessionDb : openServiceClient(), turns, startedAt };
    }
    const clarification = positionClarification(resolution.reason, turns.historyUnavailable);
    await persistExchange(sessionDb, messageText, clarification, true, {
      history_loaded: turns.sessionHistory.length,
      history_unavailable: turns.historyUnavailable,
      reference_unresolved: resolution.reason,
    });
    return streamBufferedResponse(clarification, clarification, clientId, messageText, 'deterministic-clarification');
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

  const catalogue = !pinnedArticleId && request_type === 'query' ? catalogueRequest(messageText) : null;
  if (catalogue) {
    const db = openServiceClient();
    if (!db) return agentErrorResponse(503, 'CATALOGUE_UNAVAILABLE');
    let answer: string;
    try {
      answer = await sharedCatalogueResponse(db, catalogue);
    } catch {
      console.error('[agent/chat] catalogue unavailable');
      return agentErrorResponse(503, 'CATALOGUE_UNAVAILABLE');
    }
    await persistExchange(db, messageText, answer, true);
    return streamBufferedResponse(answer, answer, clientId, messageText, 'deterministic-catalogue');
  }

  // A request for one position is read before the lease; every other request
  // keeps the lease first. See readPositionBeforeLease.
  let preloaded: ConversationRead | null = null;
  const entityMode = mode(process.env.PULSE_ENTITY_FIRST);
  const ordinal = /\bthe (first|second|third|fourth) person\b/i.test(messageText);
  if (asksForOnePosition(messageText) && !(entityMode === 'on' && ordinal && !pinnedArticleId)) {
    const outcome = await readPositionBeforeLease();
    if (outcome instanceof Response) return outcome;
    preloaded = outcome;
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

  let entityEvidence: ReturnType<typeof startQueryEntityEvidence> | undefined;
  try {
    const effectiveRequestType = intent === 'morning_brief_request' ? 'morning_brief' : request_type;
    // `started` is where this request began reading its conversation. For a
    // request for one position that read preceded the lease, so the lease wait
    // is inside the context timing too.
    const {
      db, startedAt: started, turns: { sessionHistory, historyUnavailable, sessionLoadMs, priorTurns },
    } = preloaded ?? await readConversation();

    let context: Awaited<ReturnType<typeof buildAgentContext>>;
    if (effectiveRequestType === 'query' && !pinnedArticleId) entityEvidence = startQueryEntityEvidence(db, messageText);
    try {
      context = await buildAgentContext(clientId, messageText, undefined, {
        pinnedArticleId,
        conversation: priorTurns,
      });
    } catch (err) {
      logAgentFailure('context', err);
      throw err;
    }

    const selected = effectiveRequestType === 'query' && !pinnedArticleId && entityMode === 'on'
      ? await entityFirst(entityMode, db, messageText,
        [...priorTurns].reverse().find(turn => turn.role === 'assistant')?.content ?? '', context, clientId)
      : null;
    if (selected?.scoped && selected.reply) {
      await persistExchange(db, messageText, selected.reply, true);
      return streamBufferedResponse(selected.reply, selected.reply, clientId, messageText, 'deterministic-evidence');
    }
    let memoryContext = '';
    try {
      if (db) memoryContext = await loadClientMemory(clientId, db);
    } catch (err) {
      console.error('[agent/chat] loadClientMemory failed:', err);
      memoryContext = '';
    }

    const isDocumentGroundedQuery = Boolean(context.is_document_grounded_query);
    const hasKnowledgeBaseEvidence = Boolean(context.has_knowledge_base_evidence);
    const messages = (selected?.scoped ? [] as ConversationMessage[] : priorTurns).concat({ role: 'user' as const, content: messageText });


    const boundedMemory = boundMemory(memoryContext);

    // A person-read failure keeps the institution and other verified evidence and answers with a
    // controlled status; it never fails the answer or lets the model claim unread person facts.
    // The restriction is reserved in the base budget before any optional evidence is placed.
    const entityRead = entityEvidence ? await entityEvidence.collectForConsumer() : null;
    const personUnavailable = entityRead?.status === 'person_evidence_unavailable';
    const reservedNotice = personUnavailable ? PERSON_EVIDENCE_UNAVAILABLE_NOTICE : '';
    if (entityRead?.status === 'person_evidence_unavailable') {
      console.warn('[agent/chat] person evidence unavailable', JSON.stringify({ event: 'person_evidence_unavailable',
        ...entityRead.personDiagnostic, retained_entity_bundles: entityRead.bundles.length }));
    }

    /** Builds the exact system string for a given conversation size, so the
     *  evidence allocation is decided against the request that will actually be
     *  sent rather than against a larger one that was later trimmed away. */
    const buildPromptFor = (conversationChars: number, options: BuildSystemPromptOptions = {}): string => {
      if (selected?.scoped) {
        // Never mix corrected evidence with legacy identity tags, memory or earlier answers.
        return entityEvidencePrompt(selected.instructions, selected.material)
          + RESPONSE_STYLE_INSTRUCTIONS;
      }
      const extraInputChars =
        boundedMemory.length + RESPONSE_STYLE_INSTRUCTIONS.length + reservedNotice.length + conversationChars;
      // Assembly failure follows the outer error path; never pay for an answer
      // after discarding the evidence and its source restrictions.
      const base = buildSystemPrompt(context, [], effectiveRequestType, extraInputChars, options)
        + wrapUntrustedContext('CLIENT_INTELLIGENCE_PROFILE', boundedMemory);
      return base + RESPONSE_STYLE_INSTRUCTIONS + reservedNotice + (selected ? '\n' + selected.instructions : '');
    };

    // Final ceiling on the EXACT strings handed to the provider, with the current
    // question's evidence ranked above conversation history: see
    // selectConversationForBudget. Trial builds are quiet; only the request
    // that is sent is logged.
    const attempt = (list: ConversationMessage[], quiet: boolean): BudgetAttempt => {
      const user = renderConversation(list);
      let evidence: PromptEvidenceAccounting | null = null;
      const system = buildPromptFor(user.length, { quiet, onAccounting: (a) => { evidence = a; } });
      return { system, user, evidence };
    };
    const {
      chosen, dropped: historyDroppedForBudget, reason: historyDropReason,
    } = selectConversationForBudget(messages, attempt);
    const userMessageText = chosen.user;
    const directoryEvidence = entityRead?.bundles ?? [];
    const systemPrompt = selected?.scoped ? chosen.system : appendEntityEvidenceWithPersonStatus(chosen.system, userMessageText, directoryEvidence,
      FINAL_INPUT_TOKEN_BUDGET, isDocumentGroundedQuery, personUnavailable);

    // Shadow starts only once the actual provider inputs are fixed.
    if (effectiveRequestType === 'query' && !pinnedArticleId && entityMode === 'shadow') {
      void entityFirst('shadow', db, messageText,
        [...priorTurns].reverse().find(turn => turn.role === 'assistant')?.content ?? '', context, clientId);
    }
    const finalEstimatedTokens = estimateTokens(systemPrompt) + estimateTokens(userMessageText);
    console.log('[agent/chat] prompt diagnostics', {
      isDocumentGroundedQuery,
      hasKnowledgeBaseEvidence,
      knowledge_chunk_count: context.knowledge_chunks?.length ?? 0,
      entity_evidence_available: directoryEvidence.length,
      entity_evidence_status: entityRead?.status ?? 'not_requested',
      entity_evidence_added_chars: systemPrompt.length - chosen.system.length,
      final_estimated_tokens: finalEstimatedTokens,
      final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
      history_dropped_for_budget: historyDroppedForBudget,
      history_drop_reason: historyDropReason,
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
    entityEvidence?.cancel();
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
