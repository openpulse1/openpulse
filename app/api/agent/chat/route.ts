import { NextRequest } from 'next/server';
import Groq from 'groq-sdk';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { buildAgentContext, loadClientMemory, loadSessionHistory, saveAgentSession, updateClientPreferences } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
export const maxDuration = 300;

type AgentModel = 'groq' | 'kimi' | 'openrouter' | 'claude';

const AGENT_MODEL: AgentModel = (process.env.AGENT_MODEL as AgentModel) || 'groq';

function extractMemories(text: string): Array<{ key: string; value: string }> {
  const pattern = /\[REMEMBER:\s*(.+?)\s*=\s*(.+?)\]/g;
  const memories: Array<{ key: string; value: string }> = [];
  let match;
  while ((match = pattern.exec(text)) !== null) {
    memories.push({ key: match[1].trim(), value: match[2].trim() });
  }
  return memories;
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
  // Dual auth: accept either CRON_SECRET (cron jobs) or Clerk session (dashboard users)
  let isAuthorized = false;
  if (verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    isAuthorized = true;
  }
  if (!isAuthorized) {
    try {
      const { userId } = await auth();
      if (userId) isAuthorized = true;
    } catch {
      // Auth check failed — allow through with default client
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

  // Build context (includes client lookup)
  let context: Awaited<ReturnType<typeof buildAgentContext>> | null = null;
  try {
    context = await buildAgentContext(client_id);
  } catch (err) {
    console.error('[agent/chat] buildAgentContext failed for client_id:', client_id, err);
    // Fallback: try with default client
    try {
      context = await buildAgentContext(DEFAULT_CLIENT_ID);
    } catch (err2) {
      console.error('[agent/chat] buildAgentContext failed for DEFAULT_CLIENT_ID:', err2);
    }
  }

  // If context build failed entirely, use a minimal fallback
  if (!context) {
    context = {
      client: { id: client_id, name: 'Unknown', plan: 'free' },
      client_memory: [],
      watchlist: [],
      recent_alerts: [],
      top_articles: [],
      pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 },
      context_window_date: new Date().toISOString().split('T')[0],
    };
  }

  // Knowledge base search
  let knowledgeChunks: Array<{ document_name: string; chunk_text: string }> = [];
  try {
    if (requiresKnowledgeBase(message)) {
      knowledgeChunks = await searchKnowledgeBase(message, 2);
    }
  } catch (err) {
    console.error('[agent/chat] searchKnowledgeBase failed:', err);
    knowledgeChunks = [];
  }

  // Load client memory and session history — never crash on memory failure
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

  // Build system prompt with memory injection
  let systemPrompt: string;
  try {
    const baseSystemPrompt = buildSystemPrompt(context, knowledgeChunks, request_type);
    systemPrompt = baseSystemPrompt + memoryContext;
  } catch (err) {
    console.error('[agent/chat] buildSystemPrompt failed:', err);
    systemPrompt = `You are OpenPulse, a South African public sentiment intelligence agent. Today is ${new Date().toISOString().split('T')[0]}. Answer the user's question about South African politics to the best of your ability. If you lack data, say so.`;
  }

  const messages = [
    ...sessionHistory.map((m) => ({ role: m.role as 'user' | 'assistant', content: m.content })),
    ...conversation_history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user' as const, content: message },
  ];

  // Multi-model routing
  const modelUsed = AGENT_MODEL;
  let aiResponse: Response;

  if (AGENT_MODEL === 'groq') {
    if (!process.env.GROQ_API_KEY) {
      console.error('[agent/chat] GROQ_API_KEY is not set');
      return new Response(JSON.stringify({ error: 'AI service not configured. GROQ_API_KEY missing.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      });
    }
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

    return streamGroqResponse(stream, client_id, message, modelUsed, session_id);
  } else if (AGENT_MODEL === 'kimi') {
    const apiKey = process.env.KIMI_API_KEY;
    if (!apiKey) {
      return new Response(JSON.stringify({ error: 'KIMI_API_KEY not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    aiResponse = await fetch('https://api.moonshot.cn/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'moonshot-v1-8k',
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages,
        ],
        max_tokens: 1024,
        stream: true,
      }),
    });
  } else if (AGENT_MODEL === 'openrouter') {
    const apiKey = process.env.OPENROUTER_API_KEY;
    if (!apiKey) {
      return new Response(JSON.stringify({ error: 'OPENROUTER_API_KEY not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    aiResponse = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
        'X-Title': 'OpenPulse',
      },
      body: JSON.stringify({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        messages: [
          { role: 'system', content: systemPrompt },
          ...messages,
        ],
        max_tokens: 1024,
        stream: true,
      }),
    });
  } else {
    // claude
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      return new Response(JSON.stringify({ error: 'ANTHROPIC_API_KEY not configured' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    aiResponse = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: 1024,
        stream: true,
        system: systemPrompt,
        messages,
      }),
    });
  }

  if (!aiResponse.ok) {
    const errorBody = await aiResponse.text();
    console.error(`[agent/chat] ${modelUsed} API error:`, aiResponse.status, errorBody);
    return new Response(JSON.stringify({ error: 'AI service error' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Stream SSE response (OpenAI-compatible format for kimi/openrouter, Anthropic format for claude)
  return AGENT_MODEL === 'claude'
    ? streamAnthropicResponse(aiResponse, client_id, message, modelUsed, session_id)
    : streamOpenAIResponse(aiResponse, client_id, message, modelUsed, session_id);

  } catch (err) {
    console.error('[agent/chat] Top-level error:', err);
    const encoder = new TextEncoder();
    const fallbackStream = new ReadableStream({
      start(controller) {
        const msg = 'I apologise — the intelligence analyst is temporarily unavailable. Please try again in a moment.';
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

// Groq SDK streaming (uses AsyncIterable)
async function streamGroqResponse(
  stream: AsyncIterable<Groq.Chat.Completions.ChatCompletionChunk>,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Promise<Response> {
  const encoder = new TextEncoder();
  let fullText = '';
  let tokensUsed = 0;

  const readable = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of stream) {
          const text = chunk.choices[0]?.delta?.content;
          if (text) {
            fullText += text;
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text })}\n\n`));
          }
          if (chunk.x_groq?.usage) {
            tokensUsed = (chunk.x_groq.usage.prompt_tokens ?? 0) + (chunk.x_groq.usage.completion_tokens ?? 0);
          }
        }

        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error('[agent/chat] Groq stream error:', err);
        controller.error(err);
      }

      logQuery(clientId, queryText, fullText, tokensUsed, modelUsed, sessionId);
    },
  });

  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  });
}

// OpenAI-compatible streaming (kimi, openrouter)
function streamOpenAIResponse(
  aiResponse: Response,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Response {
  const encoder = new TextEncoder();
  let fullText = '';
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
              if (text) {
                fullText += text;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text })}\n\n`));
              }
              if (event.usage) {
                tokensUsed = (event.usage.prompt_tokens ?? 0) + (event.usage.completion_tokens ?? 0);
              }
            } catch {
              // Skip unparseable
            }
          }
        }

        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error(`[agent/chat] ${modelUsed} stream error:`, err);
        controller.error(err);
      }

      logQuery(clientId, queryText, fullText, tokensUsed, modelUsed, sessionId);
    },
  });

  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  });
}

// Anthropic streaming format
function streamAnthropicResponse(
  aiResponse: Response,
  clientId: string,
  queryText: string,
  modelUsed: string,
  sessionId?: string
): Response {
  const encoder = new TextEncoder();
  let fullText = '';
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

              if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
                const text = event.delta.text;
                fullText += text;
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'text', text })}\n\n`));
              }

              if (event.type === 'message_delta' && event.usage) {
                tokensUsed = (event.usage.input_tokens ?? 0) + (event.usage.output_tokens ?? 0);
              }
            } catch {
              // Skip unparseable
            }
          }
        }

        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error('[agent/chat] Claude stream error:', err);
        controller.error(err);
      }

      logQuery(clientId, queryText, fullText, tokensUsed, modelUsed, sessionId);
    },
  });

  return new Response(readable, {
    headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' },
  });
}

// Fire-and-forget post-response work — memory failures NEVER affect requests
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

      // Log to agent_queries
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

      // Log to agent_query_log
      try {
        const detectedEntities = extractEntityNames(queryText);
        await db.from('agent_query_log').insert({
          client_id: clientId,
          query: queryText,
          query_type: detectQueryType(queryText),
          entities_referenced: detectedEntities,
        });
      } catch { /* non-fatal */ }

      // Save session
      try {
        if (sessionId) {
          await saveAgentSession(clientId, sessionId, [
            { role: 'user', content: queryText },
            { role: 'assistant', content: fullText.slice(0, 2000) },
          ], db);
        }
      } catch { /* non-fatal */ }

      // Update client preferences
      try {
        await updateClientPreferences(clientId, queryText, extractEntityNames(queryText), db);
      } catch { /* non-fatal */ }

      // Extract and save memories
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
