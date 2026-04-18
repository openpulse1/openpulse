import { NextRequest } from 'next/server';
import { auth } from '@clerk/nextjs/server';
import { verifyCronSecret } from '@/lib/auth/cron';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { callGemini } from '@/lib/ai/gemini';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

export async function POST(request: NextRequest) {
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
    context = await buildAgentContext(client_id, message);
  } catch (err) {
    return new Response(JSON.stringify({ error: err instanceof Error ? err.message : 'Failed to build context' }), {
      status: 404,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let knowledgeChunks: Array<{ document_name: string; chunk_text: string }> = [];
  if (requiresKnowledgeBase(message)) {
    knowledgeChunks = await searchKnowledgeBase(message, 3);
  }

  let systemPrompt = buildSystemPrompt(context, knowledgeChunks, 'morning_brief');

  // Directly query last-24h articles — brief must reflect actual coverage,
  // never gate on feed-status or active_feeds counts.
  try {
    const db = createServiceClient();
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: recent } = await db
      .from('articles')
      .select('title, source_name, published_at, entity_mentions, platform')
      .neq('platform', 'bluesky')
      .gte('published_at', twentyFourHoursAgo)
      .order('published_at', { ascending: false })
      .limit(30);

    const recentArr = (recent || []) as Array<{ title: string; source_name: string; published_at: string }>;

    if (recentArr.length > 0) {
      const coverage = recentArr
        .map((a) => `- [${a.source_name}] ${a.title}`)
        .join('\n');
      systemPrompt += `\n\nTODAY'S COVERAGE (${recentArr.length} articles in last 24h):\n${coverage}\n\nLead with the single most significant story above.`;
    } else {
      systemPrompt += `\n\nTODAY'S COVERAGE: Coverage is light this morning — here's the standing picture. Do NOT say "no feeds active" or "pipeline failure". Instead open with: "Coverage is light this morning — here's the standing picture:" and draw on watchlist/alerts/knowledge.`;
    }
  } catch (err) {
    console.error('[morning-brief] failed to load recent articles:', err);
  }

  let text = '';
  try {
    text = await callGemini(systemPrompt, message);
  } catch (geminiErr) {
    console.error('[morning-brief] Gemini failed:', geminiErr);
    text = "I'm having a brief connection issue. Please try again in a moment.";
  }

  const encoder = new TextEncoder();
  const fullText = text;

  const stream = new ReadableStream({
    async start(controller) {
      try {
        // Chunk the response into word-level SSE events for a streaming feel
        const words = fullText.split(/(\s+)/);
        for (const word of words) {
          if (word) {
            controller.enqueue(
              encoder.encode(`data: ${JSON.stringify({ type: 'text', text: word })}\n\n`)
            );
          }
        }
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: 0 })}\n\n`)
        );
        controller.close();
      } catch (err) {
        console.error('[agent/morning-brief] Stream error:', err);
        controller.error(err);
      }

      const db = createServiceClient();
      Promise.resolve(
        db.from('agent_queries').insert({
          client_id,
          query_text: message,
          response_preview: fullText.slice(0, 500),
          tokens_used: 0,
          model_used: 'gemini-2.5-flash',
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
