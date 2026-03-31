import { NextResponse } from 'next/server';
import Groq from 'groq-sdk';

export async function GET() {
  if (!process.env.GROQ_API_KEY) {
    return NextResponse.json({
      success: false,
      error: 'GROQ_API_KEY is not set in environment variables',
    }, { status: 503 });
  }

  try {
    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    const completion = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      messages: [{ role: 'user', content: 'Say hello in one word' }],
      max_tokens: 10,
    });

    const response = completion.choices[0]?.message?.content ?? '';

    return NextResponse.json({
      success: true,
      model: 'llama-3.3-70b-versatile',
      response,
      usage: completion.usage,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error('[test/groq] Groq API error:', error);
    return NextResponse.json({
      success: false,
      error,
    }, { status: 502 });
  }
}
