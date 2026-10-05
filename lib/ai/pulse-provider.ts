import { callGemini, GEMINI_MODEL } from '@/lib/ai/gemini';
import { assertRequestSize, callDeepSeek, DEEPSEEK_MODEL, type GenerationResult } from '@/lib/ai/deepseek';

export async function generatePulseAnswer(system: string, message: string): Promise<GenerationResult> {
  assertRequestSize(system, message);
  let primaryTokensUsed = 0;
  try {
    return await callDeepSeek(system, message, 'answer', undefined, (tokens) => { primaryTokensUsed = tokens; });
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? error.status : null;
    // Invalid input and safety rejections must not be retried with another service.
    if (status === 400 || status === 422 || (error instanceof Error && error.message === 'MODEL_CONTENT_BLOCKED')) throw error;
    console.warn('[pulse/provider] using fallback', { provider: 'deepseek', status });
    let tokensUsed = 0;
    const text = await callGemini(system, message, (tokens) => { tokensUsed = tokens; });
    return { text, model: primaryTokensUsed > 0 ? `${DEEPSEEK_MODEL} + ${GEMINI_MODEL}` : GEMINI_MODEL,
      tokensUsed: primaryTokensUsed + tokensUsed };
  }
}
