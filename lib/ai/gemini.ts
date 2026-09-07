import { GoogleGenerativeAI } from '@google/generative-ai';

export const GEMINI_MODEL = 'gemini-2.5-flash';
const RETRYABLE_GEMINI_STATUSES = new Set([429, 500, 502, 503, 504]);

type ProviderErrorShape = {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
  error?: {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    message?: unknown;
  };
};

function getGeminiApiKey(): string {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }
  return apiKey;
}

function toStatus(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') {
    const parsed = Number.parseInt(value, 10);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

function getProviderStatus(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;

  const shape = err as ProviderErrorShape;
  return (
    toStatus(shape.status) ??
    toStatus(shape.statusCode) ??
    toStatus(shape.code) ??
    toStatus(shape.error?.status) ??
    toStatus(shape.error?.statusCode) ??
    toStatus(shape.error?.code)
  );
}

export function isRetryableGeminiError(err: unknown): boolean {
  if (err instanceof Error && err.message === 'GEMINI_API_KEY_MISSING') {
    return true;
  }

  const status = getProviderStatus(err);
  if (status !== null && RETRYABLE_GEMINI_STATUSES.has(status)) {
    return true;
  }

  const message = err instanceof Error ? err.message : String(err);
  const lowerMessage = message.toLowerCase();
  return lowerMessage.includes('high demand') || lowerMessage.includes('service unavailable');
}

export async function callGemini(
  systemPrompt: string,
  userMessage: string,
  onUsage?: (tokens: number) => void,
): Promise<string> {
  if (systemPrompt.length + userMessage.length > 100_000) throw new Error('MODEL_INPUT_TOO_LARGE');
  const started = Date.now();
  try {
    const genAI = new GoogleGenerativeAI(getGeminiApiKey());
    const model = genAI.getGenerativeModel({
      model: GEMINI_MODEL,
      systemInstruction: systemPrompt,
      generationConfig: {
        maxOutputTokens: 2048,
        ...{ thinkingConfig: { thinkingBudget: 0 } },
      },
    }, { timeout: 30_000 });
    const result = await model.generateContent(userMessage);
    console.info('[gemini] generation', {
      model: GEMINI_MODEL, duration_ms: Date.now() - started,
      input_tokens: result.response.usageMetadata?.promptTokenCount ?? null,
      output_tokens: result.response.usageMetadata?.candidatesTokenCount ?? null,
      total_tokens: result.response.usageMetadata?.totalTokenCount ?? null,
      thinking: false,
    });
    onUsage?.(result.response.usageMetadata?.totalTokenCount ?? 0);
    if (result.response.candidates?.[0]?.finishReason === 'MAX_TOKENS') throw new Error('MODEL_OUTPUT_TRUNCATED');
    const text = result.response.text().trim();
    if (!text) throw new Error('MODEL_EMPTY_RESPONSE');
    return text;
  } catch (err) {
    console.error('[gemini] generation failed', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    throw err;
  }
}
