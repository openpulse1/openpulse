import OpenAI from 'openai';

let openrouter: OpenAI | null = null;

function getOpenRouterClient(): OpenAI {
  if (!openrouter) {
    openrouter = new OpenAI({
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: 'https://openrouter.ai/api/v1/',
    });
  }

  return openrouter;
}

const SYSTEM_PROMPT = `You are a South African political intelligence classifier.
Analyse text and return ONLY valid JSON with these fields:
{
  "entities": ["array of SA political entities mentioned"],
  "sentiment": -1.0 to 1.0 score,
  "topics": ["array of political topics"],
  "isRelevant": true/false (is this SA political content?)
}
No other text. Only JSON.`;

const KEYWORD_CONFIDENCE_THRESHOLD = 0.35;

export async function classifyWithLLM(
  title: string,
  content: string,
  articleId?: string,
  keywordConfidence: number = 0
): Promise<{
  entities: string[];
  sentiment: number;
  topics: string[];
  isRelevant: boolean;
}> {
  const willSkipLlm = keywordConfidence >= KEYWORD_CONFIDENCE_THRESHOLD;
  console.log(
    '[classifier] keyword confidence:',
    keywordConfidence,
    'threshold:',
    KEYWORD_CONFIDENCE_THRESHOLD,
    'will skip LLM:',
    willSkipLlm
  );

  if (willSkipLlm) {
    const result = { entities: [], sentiment: 0, topics: [], isRelevant: true };
    console.log('[classifier] result:', {
      stage: 'keyword',
      isRelevant: result.isRelevant,
      sentiment: result.sentiment,
      entities: result.entities.length,
      used_llm: false,
    });
    return result;
  }

  const text = `Title: ${title}\n\n${content?.slice(0, 1500) || ''}`;

  try {
    const response = await getOpenRouterClient().chat.completions.create({
      model: 'google/gemma-4-31b-it:free',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
      max_tokens: 300,
      temperature: 0.1,
    });
    const raw = response.choices[0]?.message?.content || '{}';
    const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim()) as {
      entities: string[];
      sentiment: number;
      topics: string[];
      isRelevant: boolean;
    };
    console.log('[classifier] result:', {
      stage: 'llm',
      isRelevant: parsed.isRelevant,
      sentiment: parsed.sentiment,
      entities: Array.isArray(parsed.entities) ? parsed.entities.length : 0,
      used_llm: true,
    });
    return parsed;
  } catch (err) {
    const e = err as Error & { status?: number };
    console.error('[classifier][openrouter] error:', e?.message || JSON.stringify(e));
    console.error('[classifier] Failed for article:', articleId ?? '(unknown)');
    throw err;
  }
}
