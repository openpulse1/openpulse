import { NextRequest } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { createServiceClient } from '@/lib/supabase/server';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import type { ClientPlan } from '@/types';

export const maxDuration = 300;

const DAILY_LIMITS: Record<string, number> = {
  tier1: 5,
  tier2: 30,
  tier3: 500,
  internal: 500,
};

async function checkRateLimit(
  clientId: string,
  plan: ClientPlan
): Promise<{ allowed: boolean; reason?: string }> {
  const limit = DAILY_LIMITS[plan] ?? 0;
  if (limit === undefined) {
    return { allowed: false, reason: 'Agent not available on this plan' };
  }

  const db = createServiceClient();
  const todayStart = new Date();
  todayStart.setUTCHours(0, 0, 0, 0);

  const { count } = await db
    .from('agent_queries')
    .select('id', { count: 'exact', head: true })
    .eq('client_id', clientId)
    .gte('created_at', todayStart.toISOString());

  if ((count ?? 0) >= limit) {
    return { allowed: false, reason: `Daily query limit reached (${limit}/day)` };
  }

  return { allowed: true };
}

function extractMemories(text: string): Array<{ key: string; value: string }> {
  const pattern = /\[REMEMBER:\s*(.+?)\s*=\s*(.+?)\]/g;
  const memories: Array<{ key: string; value: string }> = [];
  let match;
  while ((match = pattern.exec(text)) !== null) {
    memories.push({ key: match[1].trim(), value: match[2].trim() });
  }
  return memories;
}

export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const body = await request.json();
  const {
    client_id,
    message,
    request_type = 'query',
    conversation_history = [],
  } = body as {
    client_id: string;
    message: string;
    request_type: 'query' | 'morning_brief' | 'weekly_summary';
    conversation_history: Array<{ role: 'user' | 'assistant'; content: string }>;
  };

  if (!client_id || !message) {
    return new Response(JSON.stringify({ error: 'client_id and message required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Build context (includes client lookup)
  let context;
  try {
    context = await buildAgentContext(client_id);
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to build context' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Rate limit check
  const rateCheck = await checkRateLimit(client_id, context.client.plan as ClientPlan);
  if (!rateCheck.allowed) {
    return new Response(JSON.stringify({ error: rateCheck.reason }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Knowledge base search
  let knowledgeChunks: Array<{ document_name: string; chunk_text: string }> = [];
  if (requiresKnowledgeBase(message)) {
    knowledgeChunks = await searchKnowledgeBase(message, 3);
  }

  // Build system prompt
  const systemPrompt = buildSystemPrompt(context, knowledgeChunks, request_type);

  // Call Claude with streaming
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'ANTHROPIC_API_KEY not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const messages = [
    ...conversation_history.map((m) => ({ role: m.role, content: m.content })),
    { role: 'user' as const, content: message },
  ];

  const claudeResponse = await fetch('https://api.anthropic.com/v1/messages', {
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
      tools: [{
        type: 'web_search_20250305',
        name: 'web_search',
      }],
      messages,
    }),
  });

  if (!claudeResponse.ok) {
    const errorBody = await claudeResponse.text();
    console.error('[agent/chat] Claude API error:', claudeResponse.status, errorBody);
    return new Response(JSON.stringify({ error: 'AI service error' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Stream SSE response
  const encoder = new TextEncoder();
  let fullText = '';
  let tokensUsed = 0;
  let webSearchUsed = false;

  const stream = new ReadableStream({
    async start(controller) {
      const reader = claudeResponse.body?.getReader();
      if (!reader) {
        controller.close();
        return;
      }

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

              if (event.type === 'content_block_start' && event.content_block?.type === 'web_search_tool_use') {
                webSearchUsed = true;
              }

              if (event.type === 'message_delta' && event.usage) {
                tokensUsed = (event.usage.input_tokens ?? 0) + (event.usage.output_tokens ?? 0);
              }
            } catch {
              // Skip unparseable events
            }
          }
        }

        // Send done event
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error('[agent/chat] Stream error:', err);
        controller.error(err);
      }

      // Fire-and-forget: log query
      const db = createServiceClient();
      Promise.resolve(
        db.from('agent_queries').insert({
          client_id,
          query_text: message,
          response_preview: fullText.slice(0, 500),
          tokens_used: tokensUsed,
          model_used: 'claude-sonnet-4-6',
          web_search_used: webSearchUsed,
        })
      ).catch((err: unknown) => {
        console.error('[agent/chat] Failed to log query:', err);
      });

      // Fire-and-forget: extract and save memories
      const memories = extractMemories(fullText);
      for (const mem of memories) {
        Promise.resolve(
          db.from('client_memory').upsert({
            client_id,
            memory_key: mem.key,
            memory_value: mem.value,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'client_id,memory_key' })
        ).catch((err: unknown) => {
          console.error('[agent/chat] Failed to save memory:', err);
        });
      }
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    },
  });
}
