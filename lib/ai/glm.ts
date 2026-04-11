import OpenAI from 'openai';

const glm = new OpenAI({
  apiKey: process.env.GLM_API_KEY,
  baseURL: 'https://open.bigmodel.cn/api/paas/v4/',
});

type ProviderError = Error & {
  status?: number;
  response?: { status?: number; statusText?: string };
  error?: unknown;
};

export async function classifyWithGLM(text: string): Promise<{
  entities: string[];
  sentiment: number;
  topics: string[];
  isRelevant: boolean;
}> {
  if (!process.env.GLM_API_KEY) {
    throw new Error('GLM_API_KEY not set');
  }

  try {
    const response = await glm.chat.completions.create({
      model: 'glm-4-flash',
      messages: [{
        role: 'system',
        content: `You are a South African political intelligence classifier.
Analyse text and return ONLY valid JSON with these fields:
{
  "entities": ["array of SA political entities mentioned"],
  "sentiment": -1.0 to 1.0 score,
  "topics": ["array of political topics"],
  "isRelevant": true/false (is this SA political content?)
}
No other text. Only JSON.`,
      }, {
        role: 'user',
        content: text.slice(0, 2000),
      }],
      max_tokens: 300,
      temperature: 0.1,
    });

    const content = response.choices[0]?.message?.content || '{}';
    const cleaned = content.replace(/```json|```/g, '').trim();
    return JSON.parse(cleaned);
  } catch (err) {
    const e = err as ProviderError;
    console.error('[GLM] API error:', e?.message || e?.status || JSON.stringify(e));
    throw err;
  }
}

export async function classifyWithGLMVision(
  text: string,
  imageUrl: string
): Promise<{ entities: string[]; sentiment: number; description: string }> {
  if (!process.env.GLM_API_KEY) {
    throw new Error('GLM_API_KEY not set');
  }

  const response = await glm.chat.completions.create({
    model: 'glm-4v-flash',
    messages: [{
      role: 'user',
      content: [
        {
          type: 'image_url',
          image_url: { url: imageUrl },
        },
        {
          type: 'text',
          text: `Analyse this image for South African political content.
Return ONLY valid JSON:
{
  "entities": ["SA political entities visible or referenced"],
  "sentiment": -1.0 to 1.0,
  "description": "one sentence describing political content"
}
No other text. Only JSON.`,
        },
      ],
    }],
    max_tokens: 200,
    temperature: 0.1,
  });

  const content = response.choices[0]?.message?.content || '{}';
  const cleaned = content.replace(/```json|```/g, '').trim();
  return JSON.parse(cleaned);
}

export { glm };
