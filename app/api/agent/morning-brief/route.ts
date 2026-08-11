import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt } from '@/lib/ai/agent-prompt';
import { callGroq, GROQ_MODEL, isRetryableGroqError } from '@/lib/ai/groq';
import { callOpenRouterFallback, OPENROUTER_MODEL } from '@/lib/ai/openrouter';
import { createServiceClient } from '@/lib/supabase/server';
import { agentErrorResponse } from '@/lib/ai/agent-request';
import { acquirePaidUsage, releasePaidUsage } from '@/lib/redis/paid-usage-guard';
import { publicErrorResponse } from '@/lib/http/public-error';

export const maxDuration = 300;

export async function POST() {
  let client: CurrentClient;
  try {
    client = await getCurrentClientOrThrow();
  } catch (err) {
    return handleAuthError(err);
  }

  const clientId = client.id;

  // Every morning brief is a provider-backed call, so the guard is acquired
  // before any context building. Fail-closed on a Redis outage.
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
    const message = 'Generate my morning intelligence brief';

    let context;
    try {
      context = await buildAgentContext(clientId, message);
    } catch (err) {
      return publicErrorResponse({
        scope: 'agent/morning-brief',
        code: 'CONTEXT_UNAVAILABLE',
        status: 404,
        cause: err,
      });
    }

    const systemPrompt = buildSystemPrompt(context, [], 'morning_brief');

    let text = '';
    let modelUsed = GROQ_MODEL;
    try {
      text = await callGroq(systemPrompt, message);
    } catch (groqErr) {
      if (isRetryableGroqError(groqErr)) {
        console.error('[agent/provider] Groq failed, trying OpenRouter fallback', {
          message: groqErr instanceof Error ? groqErr.message : String(groqErr),
        });
        try {
          text = await callOpenRouterFallback(systemPrompt, message);
          modelUsed = OPENROUTER_MODEL;
        } catch (openRouterErr) {
          console.error('[agent/provider] OpenRouter fallback failed', {
            message: openRouterErr instanceof Error ? openRouterErr.message : String(openRouterErr),
            stack: openRouterErr instanceof Error ? openRouterErr.stack : undefined,
          });
          text = "I'm having a brief connection issue. Please try again in a moment.";
        }
      } else {
        console.error('[morning-brief] Groq failed:', groqErr);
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
  } finally {
    // Released on context failure, provider failure and success alike. The text
    // is fully generated before the Response is built, so the buffered SSE
    // delivery does not need to retain the lease.
    await releasePaidUsage({ userId: client.userId, clientId, token: lease.token });
  }
}
