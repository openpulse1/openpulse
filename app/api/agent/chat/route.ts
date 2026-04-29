import { NextRequest } from 'next/server';
import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { createServiceClient } from '@/lib/supabase/server';
import { buildAgentContext, loadClientMemory, loadSessionHistory, saveAgentSession, updateClientPreferences } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import { callGemini, isRetryableGeminiError } from '@/lib/ai/gemini';
import { callGroqFallback, GROQ_FALLBACK_MODEL } from '@/lib/ai/groq';
export const maxDuration = 300;

function extractMemories(text: string): Array<{ key: string; value: string }> {
  const pattern = /\[REMEMBER:\s*(.+?)\s*=\s*(.+?)\]/g;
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

function detectQueryType(query: string): string {
  const q = query.toLowerCase();
  if (q.includes('sentiment') || q.includes('score')) return 'sentiment';
  if (q.includes('narrative') || q.includes('story')) return 'narrative';
  if (q.includes('compar') || q.includes('vs') || q.includes('versus')) return 'comparison';
  if (q.includes('brief') || q.includes('summary') || q.includes('overview')) return 'brief';
  return 'retrieval';
}

function logAgentFailure(layer: string, err: unknown) {
  console.error('[agent/chat] failed', {
    layer,
    message: err instanceof Error ? err.message : String(err),
    stack: err instanceof Error ? err.stack : undefined,
  });
}

export async function POST(request: NextRequest) {
  let client: CurrentClient;
  try {
    client = await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  try {
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch (err) {
      console.error('[agent/chat] request.json() parse failed:', err);
      body = {};
    }

    const {
      message,
      session_id,
      request_type = 'query',
      conversation_history = [],
    } = body as {
      message: string;
      session_id?: string;
      request_type: 'query' | 'morning_brief' | 'weekly_summary';
      conversation_history: Array<{ role: 'user' | 'assistant'; content: string }>;
    };

    const clientId = client.id;

    if (!message) {
      return new Response(JSON.stringify({ error: 'message required' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    let context: Awaited<ReturnType<typeof buildAgentContext>>;
    try {
      context = await buildAgentContext(clientId, message);
    } catch (err) {
      logAgentFailure('context', err);
      throw err;
    }

    let knowledgeChunks: Array<{ document_name: string; chunk_text: string }> = [];
    try {
      if (requiresKnowledgeBase(message)) {
        knowledgeChunks = await searchKnowledgeBase(message, 2);
      }
    } catch (err) {
      console.error('[agent/chat] searchKnowledgeBase failed:', err);
      knowledgeChunks = [];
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
      const baseSystemPrompt = buildSystemPrompt(context, knowledgeChunks, request_type);
      systemPrompt = baseSystemPrompt + memoryContext;
    } catch (err) {
      logAgentFailure('prompt', err);
      systemPrompt = `You are OpenPulse, a South African public sentiment intelligence agent. Today is ${new Date().toISOString().split('T')[0]}. Answer the user's question about South African politics to the best of your ability. If you lack data, say so.`;
    }

    systemPrompt += `\n\nIMPORTANT: Never include notation tags like [REMEMBER: ...], [MEMORY: ...], [No memorable fact shared], or any bracketed system instructions in your visible response. These are internal only and must never appear in output.

HARD RULES — NEVER say these things to a user:
- Never mention "data pipeline", "ingestion", "circuit breaker", "active feeds", "feed status"
- Never say "I cannot determine" or "data is unavailable" or "verify pipeline integrity"
- Never expose infrastructure state to the user
- If you have limited data, say: "Coverage on this is thin right now — here's what I have:" then give what you do have. Never refuse to answer due to data gaps.
- Always give the best analysis possible with available context.
- If context shows 0 articles: say "I'm not seeing recent coverage on this — let me give you the broader picture:" and draw on entity history and narratives.`;

    const messages = [
      ...sessionHistory.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
      ...conversation_history.map((m) => ({ role: m.role, content: m.content })),
      { role: 'user' as const, content: message },
    ];

    const userMessageText = messages.map((m) => `${m.role}: ${m.content}`).join('\n');

    // Gemini primary, Groq fallback for temporary provider failures.
    let responseText: string;
    let modelUsed = 'gemini-2.5-flash';
    try {
      responseText = await callGemini(systemPrompt, userMessageText);
    } catch (geminiError) {
      logAgentFailure('gemini', geminiError);
      if (isRetryableGeminiError(geminiError)) {
        console.error('[agent/chat] Gemini failed, trying Groq fallback', {
          message: geminiError instanceof Error ? geminiError.message : String(geminiError),
        });
        try {
          responseText = await callGroqFallback(systemPrompt, userMessageText);
          modelUsed = GROQ_FALLBACK_MODEL;
        } catch (groqError) {
          console.error('[agent/chat] Groq fallback failed', {
            message: groqError instanceof Error ? groqError.message : String(groqError),
            stack: groqError instanceof Error ? groqError.stack : undefined,
          });
          responseText = "I'm having a brief connection issue. Please try again in a moment.";
        }
      } else {
        responseText = "I'm having a brief connection issue. Please try again in a moment.";
      }
    }

    const fullText = stripMemoryNotation(responseText);
    return streamBufferedResponse(fullText, clientId, message, modelUsed, session_id);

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
  }
}

// Buffer full response (Gemini), strip memory tags, then stream as SSE
function streamBufferedResponse(
  fullText: string,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Response {
  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text: fullText })}\n\n`));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: 0 })}\n\n`));
      controller.close();

      logQuery(clientId, queryText, fullText, 0, modelUsed, sessionId);
    },
  });

  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  });
}

function logQuery(
  clientId: string,
  queryText: string,
  fullText: string,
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
        const memories = extractMemories(fullText);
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
