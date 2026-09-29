import OpenAI from 'openai';

import { DEEPSEEK_BASE_URL, DEEPSEEK_MODEL } from './deepseek';

function getClassificationClient(): OpenAI {
  const apiKey = process.env.AZURE_OPENAI_API_KEY;
  if (!apiKey) throw new Error('CLASSIFIER_CONFIGURATION_MISSING');
  return new OpenAI({ apiKey, baseURL: DEEPSEEK_BASE_URL, maxRetries: 0, timeout: 15_000 });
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
    const response = await getClassificationClient().chat.completions.create({
      model: DEEPSEEK_MODEL,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: text },
      ],
      max_tokens: 300,
      temperature: 0.1,
    });
    if (response.choices[0]?.finish_reason === 'length') throw new Error('CLASSIFIER_OUTPUT_TRUNCATED');
    const raw = response.choices[0]?.message?.content || '{}';
    const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim()) as {
      entities: string[];
      sentiment: number;
      topics: string[];
      isRelevant: boolean;
    };
    if (!Array.isArray(parsed.entities) || parsed.entities.some(e => typeof e !== 'string') ||
        !Array.isArray(parsed.topics) || parsed.topics.some(t => typeof t !== 'string') ||
        typeof parsed.isRelevant !== 'boolean' || typeof parsed.sentiment !== 'number' ||
        !Number.isFinite(parsed.sentiment) || parsed.sentiment < -1 || parsed.sentiment > 1) {
      throw new Error('CLASSIFIER_OUTPUT_INVALID');
    }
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
    console.error('[classifier] provider failure', { status: e.status ?? null, name: e.name });
    console.error('[classifier] Failed for article:', articleId ?? '(unknown)');
    throw err;
  }
}
