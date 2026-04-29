export const OPENROUTER_MODEL = 'meta-llama/llama-3.3-70b-instruct:free';

type OpenRouterResponse = {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
};

function getOpenRouterApiKey(): string {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    console.error('OPENROUTER_API_KEY_MISSING');
    throw new Error('OPENROUTER_API_KEY_MISSING');
  }
  return apiKey;
}

export async function callOpenRouterFallback(
  systemPrompt: string,
  userMessage: string
): Promise<string> {
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${getOpenRouterApiKey()}`,
      'Content-Type': 'application/json',
      'HTTP-Referer': 'https://app.openpulse.co.za',
      'X-Title': 'OpenPulse',
    },
    body: JSON.stringify({
      model: OPENROUTER_MODEL,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userMessage },
      ],
    }),
    signal: AbortSignal.timeout(60000),
  });

  if (!response.ok) {
    throw new Error(`OPENROUTER_HTTP_${response.status}`);
  }

  const data = (await response.json()) as OpenRouterResponse;
  const text = data.choices?.[0]?.message?.content?.trim();
  if (!text) {
    throw new Error('OPENROUTER_EMPTY_RESPONSE');
  }

  return text;
}
