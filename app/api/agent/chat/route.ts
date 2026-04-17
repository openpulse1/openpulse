import { NextRequest } from 'next/server';
import Groq from 'groq-sdk';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { buildAgentContext, loadClientMemory, loadSessionHistory, saveAgentSession, updateClientPreferences } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import { callGemini } from '@/lib/ai/gemini';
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

const DEFAULT_CLIENT_ID = 'fe8a0c7f-d53e-4403-b616-51ad161defc3';

export async function POST(request: NextRequest) {
  try {
  let isAuthorized = false;
  if (verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    isAuthorized = true;
  }
  if (!isAuthorized) {
    try {
      const { userId } = await auth();
      if (userId) isAuthorized = true;
    } catch {
      isAuthorized = true;
    }
  }
  if (!isAuthorized) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch (err) {
    console.error('[agent/chat] request.json() parse failed:', err);
    body = {};
  }

  const {
    client_id: rawClientId,
    message,
    session_id,
    request_type = 'query',
    conversation_history = [],
  } = body as {
    client_id: string;
    message: string;
    session_id?: string;
    request_type: 'query' | 'morning_brief' | 'weekly_summary';
    conversation_history: Array<{ role: 'user' | 'assistant'; content: string }>;
  };

  const client_id = rawClientId || DEFAULT_CLIENT_ID;

  if (!message) {
    return new Response(JSON.stringify({ error: 'message required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const context = await buildAgentContext(client_id, message);

  let knowledgeChunks: Array<{ document_name: string; chunk_text: string }> = [];
  try {
    if (requiresKnowledgeBase(message)) {
      knowledgeChunks = await searchKnowledgeBase(message, 2);
    }
  } catch (err) {
    console.error('[agent/chat] searchKnowledgeBase failed:', err);
    knowledgeChunks = [];
  }

  let db: ReturnType<typeof createServiceClient>;
  try {
    db = createServiceClient();
  } catch (err) {
    console.error('[agent/chat] createServiceClient failed:', err);
    db = null as unknown as ReturnType<typeof createServiceClient>;
  }

  let memoryContext = '';
  try {
    if (db) memoryContext = await loadClientMemory(client_id, db);
  } catch (err) {
    console.error('[agent/chat] loadClientMemory failed:', err);
    memoryContext = '';
  }

  let sessionHistory: Array<{ role: string; content: string }> = [];
  try {
    if (db && session_id) {
      sessionHistory = await loadSessionHistory(client_id, session_id, db);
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
    console.error('[agent/chat] buildSystemPrompt failed:', err);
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

  // ===== MODEL CHAIN: Gemini → Groq → OpenRouter =====

  // 1. Try Gemini primary
  if (process.env.GEMINI_API_KEY) {
    try {
      const rawResponse = await callGemini(systemPrompt, userMessageText);
      const fullText = stripMemoryNotation(rawResponse);
      return streamBufferedResponse(fullText, client_id, message, 'gemini-2.5-flash', session_id);
    } catch (err) {
      console.error('[agent][gemini] error:', err instanceof Error ? err.message : err);
    }
  }

  // 2. Groq fallback (streaming)
  if (process.env.GROQ_API_KEY) {
    try {
      const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
      const stream = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages,
        ],
        max_tokens: 1024,
        stream: true,
      });
      return streamGroqResponse(stream, client_id, message, 'groq', session_id);
    } catch (err) {
      console.error('[agent][groq] error:', err instanceof Error ? err.message : err);
    }
  }

  // 3. OpenRouter final fallback
  if (process.env.OPENROUTER_API_KEY) {
    try {
      const aiResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'X-Title': 'OpenPulse',
        },
        body: JSON.stringify({
          model: 'google/gemma-4-31b-it:free',
          messages: [
            { role: 'system', content: systemPrompt },
            ...messages,
          ],
          max_tokens: 1024,
          stream: true,
        }),
      });

      if (!aiResponse.ok) {
        const errorBody = await aiResponse.text();
        console.error('[agent][openrouter] API error:', aiResponse.status, errorBody);
      } else {
        return streamOpenAIResponse(aiResponse, client_id, message, 'openrouter', session_id);
      }
    } catch (err) {
      console.error('[agent][openrouter] error:', err instanceof Error ? err.message : err);
    }
  }

  // All failed
  const encoder = new TextEncoder();
  const errorStream = new ReadableStream({
    start(controller) {
      const msg = 'All AI providers failed. Please try again shortly.';
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text: msg })}\n\n`));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: 0 })}\n\n`));
      controller.close();
    },
  });
  return new Response(errorStream, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  });

  } catch (err: any) {
    console.error('[agent/chat] Top-level crash:', err);
    const errMsg = err?.message || 'unknown';
    const encoder = new TextEncoder();
    const fallbackStream = new ReadableStream({
      start(controller) {
        const msg = `I'm having trouble accessing the data right now. Error: ${errMsg}. Please try again.`;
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

// Groq SDK streaming — buffer, strip, then stream
async function streamGroqResponse(
  stream: AsyncIterable<Groq.Chat.Completions.ChatCompletionChunk>,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Promise<Response> {
  const encoder = new TextEncoder();
  let rawText = '';
  let tokensUsed = 0;

  const readable = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta?.content;
          if (text) rawText += text;
          if (chunk.x_groq?.usage) {
            tokensUsed = (chunk.x_groq.usage.prompt_tokens ?? 0) + (chunk.x_groq.usage.completion_tokens ?? 0);
          }
        }

        const fullText = stripMemoryNotation(rawText);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text: fullText })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error('[agent/chat] Groq stream error:', err);
        controller.error(err);
      }

      logQuery(clientId, queryText, stripMemoryNotation(rawText), tokensUsed, modelUsed, sessionId);
    },
  });

  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  });
}

// OpenAI-compatible streaming — buffer, strip, then stream
function streamOpenAIResponse(
  aiResponse: Response,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Response {
  const encoder = new TextEncoder();
  let rawText = '';
  let tokensUsed = 0;

  const readable = new ReadableStream({
    async start(controller) {
      const reader = aiResponse.body?.getReader();
      if (!reader) { controller.close(); return; }

      const decoder = new TextDecoder();
      let buffer = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';

          for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') continue;

            try {
              const event = JSON.parse(data);
              const text = event.choices?.[0]?.delta?.content;
              if (text) rawText += text;
              if (event.usage) {
                tokensUsed = (event.usage.prompt_tokens ?? 0) + (event.usage.completion_tokens ?? 0);
              }
            } catch {
              // Skip unparseable
            }
          }
        }

        const fullText = stripMemoryNotation(rawText);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text: fullText })}\n\n`));
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error(`[agent/chat] ${modelUsed} stream error:`, err);
        controller.error(err);
      }

      logQuery(clientId, queryText, stripMemoryNotation(rawText), tokensUsed, modelUsed, sessionId);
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
