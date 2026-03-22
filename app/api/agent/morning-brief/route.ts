import { NextRequest } from 'next/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

export async function POST(request: NextRequest) {
  if (!verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const body = await request.json();
  const { client_id } = body as { client_id: string };

  if (!client_id) {
    return new Response(JSON.stringify({ error: 'client_id required' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const message = 'Generate my morning intelligence brief';

  let context;
  try {
    context = await buildAgentContext(client_id);
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to build context' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Knowledge base search
  let knowledgeChunks: Array<{ document_name: string; chunk_text: string }> = [];
  if (requiresKnowledgeBase(message)) {
    knowledgeChunks = await searchKnowledgeBase(message, 3);
  }

  const systemPrompt = buildSystemPrompt(context, knowledgeChunks, 'morning_brief');

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'ANTHROPIC_API_KEY not configured' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' },
    });
  }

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
      messages: [{ role: 'user', content: message }],
    }),
  });

  if (!claudeResponse.ok) {
    const errorBody = await claudeResponse.text();
    console.error('[agent/morning-brief] Claude API error:', claudeResponse.status, errorBody);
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

        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`));
        controller.close();
      } catch (err) {
        console.error('[agent/morning-brief] Stream error:', err);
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
        console.error('[agent/morning-brief] Failed to log query:', err);
      });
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
