/**
 * Standalone test script for debugging AI provider errors.
 * Run with: npx tsx scripts/test-sentiment.ts
 */

import { readFileSync } from 'fs';
import { resolve } from 'path';

// Load .env.local manually (no dotenv dependency)
const envPath = resolve(__dirname, '..', '.env.local');
const envContent = readFileSync(envPath, 'utf-8');
for (const line of envContent.split('\n')) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) continue;
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx === -1) continue;
  const key = trimmed.slice(0, eqIdx);
  const value = trimmed.slice(eqIdx + 1);
  if (!process.env[key]) process.env[key] = value;
}

const TEST_CONTENT = `The ANC has announced new policy reforms aimed at addressing unemployment in South Africa.
President Ramaphosa stated that the party remains committed to economic transformation,
but opposition leaders from the DA have criticised the plan as insufficient.`;

const ENTITY_CONTEXT = [
  {
    entity_id: 'anc-uuid-placeholder',
    name: 'African National Congress',
    keywords: ['ANC', 'African National Congress', 'Ramaphosa'],
  },
];

const SYSTEM_PROMPT = `You are a South African political sentiment analyst. Return only valid JSON. No markdown, no explanation, no code fences.

Your response must be a single JSON object with this exact structure:
{
  "entity_mentions": [{"entity_id": "string", "sentiment_score": number, "confidence": number}],
  "dominant_themes": ["string"],
  "issue_categories": ["string"],
  "classifier_confidence": number
}

Rules:
- entity_mentions: array of objects for each entity detected in the content. sentiment_score ranges from -1.0 (maximally negative) to 1.0 (maximally positive). confidence ranges from 0.0 to 1.0.
- dominant_themes: up to 5 key themes from the content.
- issue_categories: only from this list: electricity, water, crime, housing, land, unemployment, economy. Empty array if none apply.
- classifier_confidence: your overall confidence in this analysis, 0.0 to 1.0.
- Only include entities that are actually mentioned or clearly referenced in the content.`;

function buildUserPrompt(): string {
  const entities = ENTITY_CONTEXT.map(
    (e) => {
      const keywords = e.keywords.map((keyword) => `"${keyword}"`).join(', ');
      return `{ id: "${e.entity_id}", name: "${e.name}", keywords: [${keywords}] }`;
    }
  ).join('\n');

  return `Analyse sentiment toward each mentioned entity in this content.

Content:
${TEST_CONTENT}

Known entities:
${entities}`;
}

async function testGroq(): Promise<void> {
  console.log('\n========== TESTING GROQ ==========');
  console.log('GROQ_API_KEY present:', !!process.env.GROQ_API_KEY);
  console.log('GROQ_API_KEY prefix:', process.env.GROQ_API_KEY?.slice(0, 10) + '...');

  try {
    const { default: Groq } = await import('groq-sdk');
    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

    console.log('Sending request to Groq...');
    const completion = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: buildUserPrompt() },
      ],
      temperature: 0.1,
      response_format: { type: 'json_object' },
    });

    const raw = completion.choices[0]?.message?.content;
    console.log('Groq response status: SUCCESS');
    console.log('Groq model used:', completion.model);
    console.log('Groq usage:', JSON.stringify(completion.usage));
    console.log('Groq raw response:', raw);

    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        console.log('Groq parsed JSON:', JSON.stringify(parsed, null, 2));
      } catch (parseErr) {
        console.error('Groq JSON parse error:', parseErr);
      }
    }
  } catch (err: unknown) {
    const error = err as Error & {
      status?: number;
      error?: unknown;
      response?: { status: number; statusText: string };
      headers?: Record<string, string>;
    };
    console.error('GROQ ERROR:', {
      message: error.message,
      status: error.status ?? error.response?.status,
      statusText: error.response?.statusText,
      errorBody: error.error,
      name: error.name,
      stack: error.stack?.split('\n').slice(0, 5).join('\n'),
    });
  }
}

async function testOpenRouter(): Promise<void> {
  console.log('\n========== TESTING OPENROUTER ==========');
  console.log('OPENROUTER_API_KEY present:', !!process.env.OPENROUTER_API_KEY);
  console.log('OPENROUTER_API_KEY prefix:', process.env.OPENROUTER_API_KEY?.slice(0, 15) + '...');

  try {
    console.log('Sending request to OpenRouter...');
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.OPENROUTER_API_KEY}`,
        'X-Title': 'OpenPulse',
      },
      body: JSON.stringify({
        model: 'meta-llama/llama-3.3-70b-instruct:free',
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt() },
        ],
        temperature: 0.1,
      }),
    });

    console.log('OpenRouter HTTP status:', response.status, response.statusText);
    console.log(
      'OpenRouter response headers:',
      JSON.stringify(Object.fromEntries(response.headers.entries()), null, 2)
    );

    const bodyText = await response.text();

    if (!response.ok) {
      console.error('OPENROUTER ERROR BODY:', bodyText);
      return;
    }

    console.log('OpenRouter raw body:', bodyText);

    try {
      const data = JSON.parse(bodyText);
      const raw = data.choices?.[0]?.message?.content;
      console.log('OpenRouter extracted content:', raw);

      if (raw) {
        const cleaned = raw
          .replace(/^```(?:json)?\s*\n?/i, '')
          .replace(/\n?```\s*$/i, '');
        try {
          const parsed = JSON.parse(cleaned);
          console.log('OpenRouter parsed JSON:', JSON.stringify(parsed, null, 2));
        } catch (parseErr) {
          console.error('OpenRouter JSON parse error:', parseErr);
          console.error('Cleaned string was:', cleaned);
        }
      }
    } catch (parseErr) {
      console.error('OpenRouter response body parse error:', parseErr);
    }
  } catch (err: unknown) {
    const error = err as Error;
    console.error('OPENROUTER FETCH ERROR:', {
      message: error.message,
      name: error.name,
      stack: error.stack?.split('\n').slice(0, 5).join('\n'),
    });
  }
}

async function main(): Promise<void> {
  console.log('=== OpenPulse Sentiment Provider Test ===');
  console.log('Testing with ANC entity context and a short news snippet.\n');

  await testGroq();
  await testOpenRouter();

  console.log('\n=== Test complete ===');
}

main();
