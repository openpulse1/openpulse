import OpenAI from 'openai';

export const DEEPSEEK_MODEL = 'DeepSeek-V4.1-Flash';
export const DEEPSEEK_BASE_URL = 'https://openpulse1-2-resource.services.ai.azure.com/openai/v1';
export const MAX_REQUEST_CHARS = 100_000;

export type GenerationResult = {
  text: string;
  model: string;
  tokensUsed: number;
};

export function assertRequestSize(system: string, message: string): void {
  if (system.length + message.length > MAX_REQUEST_CHARS) {
    throw new Error('MODEL_INPUT_TOO_LARGE');
  }
}

export async function callDeepSeek(
  system: string,
  message: string,
  purpose: 'answer' | 'keywords' = 'answer',
  timeoutMs?: number,
  onUsage?: (tokens: number) => void,
): Promise<GenerationResult> {
  assertRequestSize(system, message);
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('MODEL_DEADLINE_EXPIRED');
  }
  const apiKey = process.env.AZURE_OPENAI_API_KEY;
  if (!apiKey) throw new Error('AZURE_OPENAI_API_KEY_MISSING');
  const client = new OpenAI({
    apiKey,
    baseURL: DEEPSEEK_BASE_URL,
    maxRetries: 0,
    timeout: Math.min(purpose === 'keywords' ? 8_000 : 30_000, timeoutMs ?? Number.POSITIVE_INFINITY),
  });
  const body = {
    model: DEEPSEEK_MODEL,
    messages: [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: message },
    ],
    stream: false as const,
    ...(purpose === 'answer' ? { reasoning_effort: 'high' as const } : {}),
    max_tokens: purpose === 'keywords' ? 128 : 4_096,
  };
  const started = Date.now();
  const result = await client.chat.completions.create(body);
  console.info('[deepseek] generation', {
    purpose, model: DEEPSEEK_MODEL, duration_ms: Date.now() - started,
    input_tokens: result.usage?.prompt_tokens ?? null,
    output_tokens: result.usage?.completion_tokens ?? null,
    finish_reason: result.choices[0]?.finish_reason ?? null,
  });
  const tokensUsed = result.usage?.total_tokens ?? 0;
  onUsage?.(tokensUsed);
  if (result.choices[0]?.finish_reason === 'content_filter') throw new Error('MODEL_CONTENT_BLOCKED');
  if (result.choices[0]?.finish_reason === 'length') throw new Error('MODEL_OUTPUT_TRUNCATED');
  const text = result.choices[0]?.message.content?.trim();
  if (!text) throw new Error('MODEL_EMPTY_RESPONSE');
  return { text, model: DEEPSEEK_MODEL, tokensUsed };
}
