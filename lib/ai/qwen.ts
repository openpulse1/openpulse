import OpenAI from 'openai';

export const QWEN_MODEL = 'qwen3.8-flash';
export const QWEN_BASE_URL = 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1';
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

export async function callQwen(
  system: string,
  message: string,
  purpose: 'answer' | 'keywords' = 'answer',
): Promise<GenerationResult> {
  assertRequestSize(system, message);
  const apiKey = process.env.QWEN_API_KEY;
  if (!apiKey) throw new Error('QWEN_API_KEY_MISSING');
  const client = new OpenAI({
    apiKey,
    baseURL: QWEN_BASE_URL,
    maxRetries: 0,
    timeout: purpose === 'keywords' ? 8_000 : 30_000,
  });
  const body = {
    model: QWEN_MODEL,
    messages: [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: message },
    ],
    stream: false as const,
    enable_thinking: false,
    max_tokens: purpose === 'keywords' ? 128 : 2_048,
  };
  const started = Date.now();
  const result = await client.chat.completions.create(body);
  console.info('[qwen] generation', {
    purpose, model: QWEN_MODEL, duration_ms: Date.now() - started,
    input_tokens: result.usage?.prompt_tokens ?? null,
    output_tokens: result.usage?.completion_tokens ?? null,
    finish_reason: result.choices[0]?.finish_reason ?? null,
    thinking: false,
  });
  if (result.choices[0]?.finish_reason === 'content_filter') throw new Error('MODEL_CONTENT_BLOCKED');
  if (result.choices[0]?.finish_reason === 'length') throw new Error('MODEL_OUTPUT_TRUNCATED');
  const text = result.choices[0]?.message.content?.trim();
  if (!text) throw new Error('MODEL_EMPTY_RESPONSE');
  return { text, model: QWEN_MODEL, tokensUsed: result.usage?.total_tokens ?? 0 };
}
