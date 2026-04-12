import OpenAI from 'openai';

const groq = new OpenAI({
  apiKey: process.env.GROQ_API_KEY,
  baseURL: 'https://api.groq.com/openai/v1',
});

const openrouter = new OpenAI({
  apiKey: process.env.OPENROUTER_API_KEY,
  baseURL: 'https://openrouter.ai/api/v1/',
});

const SYSTEM_PROMPT = `You are a South African political intelligence classifier.
Analyse text and return ONLY valid JSON with these fields:
{
  "entities": ["array of SA political entities mentioned"],
  "sentiment": -1.0 to 1.0 score,
  "topics": ["array of political topics"],
  "isRelevant": true/false (is this SA political content?)
}
No other text. Only JSON.`;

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

  // Primary: Groq llama-3.3-70b-versatile
  try {
    const response = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
      max_tokens: 300,
      temperature: 0.1,
    });
    const raw = response.choices[0]?.message?.content || '{}';
    return JSON.parse(raw.replace(/```json|```/g, '').trim());
  } catch (groqError) {
    const e = groqError as Error & { status?: number };
    console.error('[classifier][groq] error:', e?.message || JSON.stringify(e));

    // Fallback: OpenRouter google/gemma-4-31b-it:free
    try {
      const response = await openrouter.chat.completions.create({
        model: 'google/gemma-4-31b-it:free',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: text },
        ],
        max_tokens: 300,
        temperature: 0.1,
      });
      const raw = response.choices[0]?.message?.content || '{}';
      return JSON.parse(raw.replace(/```json|```/g, '').trim());
    } catch (orError) {
      const f = orError as Error & { status?: number };
      console.error('[classifier][openrouter] error:', f?.message || JSON.stringify(f));
      console.error('[classifier] All providers failed for article:', articleId ?? '(unknown)');
      throw orError;
    }
  }
}
