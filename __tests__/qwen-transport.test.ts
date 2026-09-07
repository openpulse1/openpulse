import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callQwen } from '@/lib/ai/qwen';
import { callGemini } from '@/lib/ai/gemini';
import { embedText } from '@/lib/knowledge/embed';

beforeEach(() => {
  vi.stubEnv('QWEN_API_KEY', 'fixture-qwen-key');
  vi.stubEnv('GEMINI_API_KEY', 'fixture-gemini-key');
  vi.stubEnv('OPENAI_API_KEY', 'fixture-embedding-key');
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('provider SDK transport contracts', () => {
  it('does not retry a failed interactive embedding request', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await expect(embedText('Question')).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('serializes thinking off and output limits through the real compatible SDK', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: 'Answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 1, total_tokens: 31 },
    }), { headers: { 'Content-Type': 'application/json' } }));
    vi.stubGlobal('fetch', fetch);
    expect(await callQwen('Evidence', 'Question')).toMatchObject({ text: 'Answer', tokensUsed: 31 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe('https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions');
    expect(JSON.parse(init.body as string)).toMatchObject({ enable_thinking: false, max_tokens: 2048, stream: false });
  });
  it('does not automatically retry a retryable Qwen response', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'unavailable' } }), { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await expect(callQwen('Evidence', 'Question')).rejects.toMatchObject({ status: 503 });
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
