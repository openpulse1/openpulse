import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { callGemini, isRetryableGeminiError } from '@/lib/ai/gemini';
import { callGroqFallback, GROQ_FALLBACK_MODEL } from '@/lib/ai/groq';
import { requiresKnowledgeBase, searchKnowledgeBase } from '@/lib/ai/knowledge-loader';
import { createServiceClient } from '@/lib/supabase/server';

export const maxDuration = 300;

export async function POST() {
  let client: CurrentClient;
  try {
    client = await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const clientId = client.id;

  const message = 'Generate my morning intelligence brief';

  let context;
  try {
    context = await buildAgentContext(clientId, message);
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

  // Directly query last-24h articles — brief must ALWAYS generate,
  // never gate on feed-status or active_feeds counts.
  try {
    const supabase = createServiceClient();
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data: recentArticles } = await supabase
      .from('articles')
      .select('title, source_name, published_at, entity_mentions, url')
      .neq('platform', 'bluesky')
      .gte('published_at', twentyFourHoursAgo)
      .order('published_at', { ascending: false })
      .limit(40);

    const arr = (recentArticles ?? []) as Array<{ title: string; source_name: string }>;

    if (arr.length > 0) {
      const coverage =
        `COVERAGE TODAY (${arr.length} articles):\n` +
        arr.map((a) => `- [${a.source_name}] ${a.title}`).join('\n');
      systemPrompt += `\n\n${coverage}\n\nLead with the single most significant story above.`;
    } else {
      systemPrompt += `\n\nCoverage is light this morning.`;
    }
  } catch (err) {
    console.error('[morning-brief] failed to load recent articles:', err);
  }

  let text = '';
  let modelUsed = 'gemini-2.5-flash';
  try {
    text = await callGemini(systemPrompt, message);
  } catch (geminiErr) {
    if (isRetryableGeminiError(geminiErr)) {
      console.error('[morning-brief] Gemini failed, trying Groq fallback', {
        message: geminiErr instanceof Error ? geminiErr.message : String(geminiErr),
      });
      try {
        text = await callGroqFallback(systemPrompt, message);
        modelUsed = GROQ_FALLBACK_MODEL;
      } catch (groqErr) {
        console.error('[morning-brief] Groq fallback failed', {
          message: groqErr instanceof Error ? groqErr.message : String(groqErr),
          stack: groqErr instanceof Error ? groqErr.stack : undefined,
        });
        text = "I'm having a brief connection issue. Please try again in a moment.";
      }
    } else {
      console.error('[morning-brief] Gemini failed:', geminiErr);
      text = "I'm having a brief connection issue. Please try again in a moment.";
    }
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
          client_id: clientId,
          query_text: message,
          response_preview: fullText.slice(0, 500),
          tokens_used: 0,
          model_used: modelUsed,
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
