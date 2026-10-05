import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callDeepSeek } from '@/lib/ai/deepseek';
import { callGemini } from '@/lib/ai/gemini';
import { embedText } from '@/lib/knowledge/embed';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';

beforeEach(() => {
  vi.stubEnv('AZURE_OPENAI_API_KEY', 'fixture-deepseek-key');
  vi.stubEnv('GEMINI_API_KEY', 'fixture-gemini-key');
  vi.stubEnv('OPENAI_API_KEY', 'fixture-embedding-key');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('provider SDK transport contracts', () => {
  it.each(['length', 'stop'])('retains observed primary usage before falling back from unusable output (%s)', async (finishReason) => {
    const privateReasoning = 'Private reasoning must never be returned or logged.';
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({
        choices: [{ message: { content: '', reasoning_content: privateReasoning }, finish_reason: finishReason }],
        usage: { prompt_tokens: 8, completion_tokens: 2048, total_tokens: 2056 },
      }), { headers: { 'Content-Type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: 'Complete fallback.' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 2, totalTokenCount: 32 },
      }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await generatePulseAnswer('Evidence', 'Question')).toEqual({
      text: 'Complete fallback.', model: 'DeepSeek-V4.1-Flash + gemini-2.5-flash', tokensUsed: 2088,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain(privateReasoning);
  });
  it('does not retry a failed interactive embedding request', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await expect(embedText('Question')).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('serializes the deployment and output limits through the real compatible SDK', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'Answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 1, total_tokens: 31 },
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await callDeepSeek('Evidence', 'Question')).toMatchObject({ text: 'Answer', tokensUsed: 31 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe('https://openpulse1-2-resource.services.ai.azure.com/openai/v1/chat/completions');
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer fixture-deepseek-key');
    expect(JSON.parse(init.body as string)).toEqual({
      model: 'DeepSeek-V4.1-Flash',
      messages: [{ role: 'system', content: 'Evidence' }, { role: 'user', content: 'Question' }],
      max_tokens: 4096, stream: false, reasoning_effort: 'high',
    });
  });
  it('keeps the bounded keyword request outside the answer reasoning mode', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'municipal water' }, finish_reason: 'stop' }],
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await callDeepSeek('Extract keywords', 'Question', 'keywords')).toMatchObject({ text: 'municipal water' });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    const body = JSON.parse(init.body as string);
    expect(body.max_tokens).toBe(128);
    expect(body.reasoning_effort).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not automatically retry a retryable DeepSeek response', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await expect(callDeepSeek('Evidence', 'Question')).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('sends bounded, non-thinking Gemini fallback and reports actual usage', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      candidates: [{ content: { role: 'model', parts: [{ text: 'Fallback' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 2, totalTokenCount: 32 },
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    const usage = vi.fn();
    expect(await callGemini('Evidence', 'Question', usage)).toBe('Fallback');
    expect(usage).toHaveBeenCalledWith(32);
    const [, init] = fetch.mock.calls[0] as unknown as [unknown, RequestInit];
    expect(JSON.parse(init.body as string)).toMatchObject({ generationConfig: { maxOutputTokens: 2048, thinkingConfig: { thinkingBudget: 0 } } });
  });
  it('aborts a stalled Gemini request at the configured deadline', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }));
    vi.stubGlobal('fetch', fetch);
    const result = expect(callGemini('Evidence', 'Question')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(30_001);
    await result;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
