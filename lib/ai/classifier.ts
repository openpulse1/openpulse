import OpenAI from 'openai';
import { classifyWithGLM } from './glm';

const openrouter = new OpenAI({
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1/',
});

type ProviderError = Error & {
  status?: number;
  response?: { status?: number; statusText?: string };
  error?: unknown;
};

export async function classifyWithLLM(
  title: string,
  content: string,
  articleId?: string
): Promise<{
  entities: string[];
  sentiment: number;
  topics: string[];
  isRelevant: boolean;
}> {
  const text = `Title: ${title}\n\n${content?.slice(0, 1500) || ''}`;

  try {
    return await classifyWithGLM(text);
  } catch (glmError) {
    const g = glmError as ProviderError;
    console.error('[classifier] GLM failed, trying OpenRouter fallback:', g?.message || g?.status || JSON.stringify(g));

    try {
      const response = await openrouter.chat.completions.create({
        model: 'mistralai/mistral-7b-instruct:free',
        messages: [{
          role: 'system',
          content: `South African political classifier. Return ONLY JSON:
{"entities":[],"sentiment":0,"topics":[],"isRelevant":false}`,
        }, {
          role: 'user',
          content: text,
        }],
        max_tokens: 200,
        temperature: 0.1,
      });
      const responseContent = response.choices[0]?.message?.content || '{}';
      return JSON.parse(responseContent.replace(/```json|```/g, '').trim());
    } catch (fallbackError) {
      const f = fallbackError as ProviderError;
      console.error('[OpenRouter fallback] API error:', f?.message || f?.status || JSON.stringify(f));
      console.error('[classifier] All providers failed for article:', articleId ?? '(unknown)', 'last error:', f?.message || JSON.stringify(f));
      throw fallbackError;
    }
  }
}
