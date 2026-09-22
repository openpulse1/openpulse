import { getCurrentClientOrThrow, handleAuthError, type CurrentClient } from '@/lib/auth/get-client';
import { buildAgentContext } from '@/lib/ai/agent-context';
import { buildSystemPrompt, FINAL_INPUT_TOKEN_BUDGET } from '@/lib/ai/agent-prompt';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';
import { RESPONSE_STYLE_INSTRUCTIONS, estimateTokens, stripMemoryNotation } from '@/lib/ai/agent-delivery';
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

    // The same response rules and the same final ceiling as the chat route,
    // measured on the exact strings handed to the provider. A brief carries no
    // conversation to shed, so a request that does not fit is refused here,
    // before it is sent and charged for, rather than trimmed by a provider.
    const systemPrompt = buildSystemPrompt(context, [], 'morning_brief', RESPONSE_STYLE_INSTRUCTIONS.length + message.length)
      + RESPONSE_STYLE_INSTRUCTIONS;
    const finalEstimatedTokens = estimateTokens(systemPrompt) + estimateTokens(message);
    console.log('[agent/morning-brief] prompt diagnostics', {
      final_estimated_tokens: finalEstimatedTokens,
      final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
    });
    if (finalEstimatedTokens > FINAL_INPUT_TOKEN_BUDGET) {
      console.error('[agent/morning-brief] refusing oversized request before generation', {
        final_estimated_tokens: finalEstimatedTokens,
        final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
      });
      return agentErrorResponse(413, 'REQUEST_CONTEXT_TOO_LARGE', {
        final_estimated_tokens: finalEstimatedTokens,
        final_input_token_budget: FINAL_INPUT_TOKEN_BUDGET,
        estimate_basis: 'characters/4, not a tokenizer count',
      });
    }

    let text = '';
    let modelUsed = 'unavailable';
    let tokensUsed = 0;
    try {
      const generation = await generatePulseAnswer(systemPrompt, message);
      // Memory notation is written for the extractor, never for the reader:
      // the visible brief and its logged preview carry none of it.
      text = stripMemoryNotation(generation.text);
      modelUsed = generation.model;
      tokensUsed = generation.tokensUsed;
    } catch {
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
            encoder.encode(`data: ${JSON.stringify({ type: 'done', tokens_used: tokensUsed })}\n\n`)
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
            tokens_used: tokensUsed,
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
