import { NextRequest } from 'next/server';
import Groq from 'groq-sdk';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

export async function POST(request: NextRequest) {
  if (!process.env.GROQ_API_KEY) {
    console.error('[agent/morning-brief] GROQ_API_KEY is not set');
    return new Response(JSON.stringify({ error: 'AI service not configured. GROQ_API_KEY missing.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Dual auth: accept either CRON_SECRET (cron jobs) or Clerk session (dashboard users)
  let isAuthorized = false;
  if (verifyCronSecret(request.headers.get('authorization'), request.headers.get('x-cron-secret'))) {
    isAuthorized = true;
  }
  if (!isAuthorized) {
    const { userId } = await auth();
    if (userId) isAuthorized = true;
  }
  if (!isAuthorized) {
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

  const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

  let groqStream;
  try {
    groqStream = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: message },
      ],
      max_tokens: 1024,
      stream: true,
    });
  } catch (err) {
    console.error('[agent/morning-brief] Groq API error:', err);
    return new Response(JSON.stringify({ error: 'AI service error' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const encoder = new TextEncoder();
  let fullText = '';
  let tokensUsed = 0;

  const stream = new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of groqStream) {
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
          model_used: 'groq',
          web_search_used: false,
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
