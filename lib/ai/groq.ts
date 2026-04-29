import Groq from 'groq-sdk';

export const GROQ_MODEL = 'llama-3.3-70b-versatile';
const RETRYABLE_GROQ_STATUSES = new Set([429, 500, 502, 503, 504]);

type ProviderErrorShape = {
  status?: unknown;
  statusCode?: unknown;
  code?: unknown;
};

function getGroqApiKey(): string {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) {
    throw new Error('GROQ_API_KEY_MISSING');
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
  return toStatus(shape.status) ?? toStatus(shape.statusCode) ?? toStatus(shape.code);
}

export function isRetryableGroqError(err: unknown): boolean {
  if (err instanceof Error && err.message === 'GROQ_API_KEY_MISSING') {
    return true;
  }

  const status = getProviderStatus(err);
  if (status !== null && RETRYABLE_GROQ_STATUSES.has(status)) {
    return true;
  }

  const message = err instanceof Error ? err.message : String(err);
  const lowerMessage = message.toLowerCase();
  return (
    lowerMessage.includes('network') ||
    lowerMessage.includes('timeout') ||
    lowerMessage.includes('timed out') ||
    lowerMessage.includes('fetch failed') ||
    lowerMessage.includes('econnreset') ||
    lowerMessage.includes('enotfound') ||
    lowerMessage.includes('und_err')
  );
}

export async function callGroq(
  systemPrompt: string,
  userMessage: string
): Promise<string> {
  try {
    const groq = new Groq({ apiKey: getGroqApiKey() });
    const completion = await groq.chat.completions.create({
      model: GROQ_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    });

    const text = completion.choices[0]?.message?.content?.trim();
    if (!text) {
      throw new Error('GROQ_EMPTY_RESPONSE');
    }

    return text;
  } catch (err) {
    console.error('[groq] generation failed', {
      message: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined,
    });
    throw err;
  }
}
