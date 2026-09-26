import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ create: vi.fn(), options: vi.fn(), gemini: vi.fn() }));
vi.mock('openai', () => ({
  default: class {
    constructor(options: unknown) { h.options(options); }
    chat = { completions: { create: h.create } };
  },
}));
vi.mock('@/lib/ai/gemini', () => ({ GEMINI_MODEL: 'gemini-test', callGemini: h.gemini }));

import { callDeepSeek, MAX_REQUEST_CHARS, DEEPSEEK_BASE_URL, DEEPSEEK_MODEL } from '@/lib/ai/deepseek';
import { generatePulseAnswer } from '@/lib/ai/pulse-provider';
import { extractKeywords } from '@/lib/knowledge/extract-keywords';

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AZURE_OPENAI_API_KEY', 'fixture-key');
  h.create.mockResolvedValue({
    choices: [{ message: { content: 'Answer' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
  });
  h.gemini.mockImplementation(async (_s, _u, usage) => { usage?.(30); return 'Fallback'; });
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('bounded DeepSeek requests', () => {
  it('uses the Foundry deployment, no SDK retry and bounded answer output', async () => {
    expect(await generatePulseAnswer('Evidence', 'Question')).toEqual({ text: 'Answer', model: DEEPSEEK_MODEL, tokensUsed: 25 });
    expect(h.options).toHaveBeenCalledWith({ apiKey: 'fixture-key', baseURL: DEEPSEEK_BASE_URL, maxRetries: 0, timeout: 30000 });
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ model: DEEPSEEK_MODEL, max_tokens: 2048, stream: false }));
    expect(h.gemini).not.toHaveBeenCalled();
  });
  it('bounds keyword extraction separately and normalizes its output', async () => {
    h.create.mockResolvedValue({ choices: [{ message: { content: '"ANC"\ncoalitions' }, finish_reason: 'stop' }] });
    expect(await extractKeywords('What about ANC coalitions?')).toBe('ANC coalitions');
    expect(h.options).toHaveBeenCalledWith(expect.objectContaining({ timeout: 8000 }));
    expect(h.create).toHaveBeenCalledWith(expect.objectContaining({ max_tokens: 128 }));
  });
  it('makes no keyword call for empty input', async () => {
    expect(await extractKeywords('  ')).toBe('');
    expect(h.create).not.toHaveBeenCalled();
  });
  it('uses deterministic keywords on failure, without another model attempt', async () => {
    h.create.mockRejectedValue(new Error('timeout'));
    expect(await extractKeywords('ANC coalitions?')).toBe('anc coalitions');
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.gemini).not.toHaveBeenCalled();
  });
  it('rejects oversized input before either provider is called', async () => {
    await expect(generatePulseAnswer('x'.repeat(MAX_REQUEST_CHARS), 'x')).rejects.toThrow('MODEL_INPUT_TOO_LARGE');
    expect(h.create).not.toHaveBeenCalled();
    expect(h.gemini).not.toHaveBeenCalled();
  });
  it('fails over once, preserving both request halves and actual usage', async () => {
    h.create.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    expect(await generatePulseAnswer('Evidence', 'Question')).toEqual({ text: 'Fallback', model: 'gemini-test', tokensUsed: 30 });
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.gemini).toHaveBeenCalledExactlyOnceWith('Evidence', 'Question', expect.any(Function));
  });
  it.each([400, 422])('does not retry rejected input (%i) through fallback', async (status) => {
    h.create.mockRejectedValue(Object.assign(new Error('rejected'), { status }));
    await expect(generatePulseAnswer('Evidence', 'Question')).rejects.toThrow('rejected');
    expect(h.gemini).not.toHaveBeenCalled();
  });
  it('propagates total provider failure without a third attempt', async () => {
    h.create.mockRejectedValue(new Error('offline'));
    h.gemini.mockRejectedValue(new Error('offline too'));
    await expect(generatePulseAnswer('Evidence', 'Question')).rejects.toThrow('offline too');
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(h.gemini).toHaveBeenCalledTimes(1);
  });
  it('does not present truncated output as a complete answer', async () => {
    h.create.mockResolvedValue({ choices: [{ message: { content: 'Partial' }, finish_reason: 'length' }] });
    await expect(callDeepSeek('Evidence', 'Question')).rejects.toThrow('MODEL_OUTPUT_TRUNCATED');
  });
  it('rejects empty responses', async () => {
    h.create.mockResolvedValue({ choices: [{ message: { content: ' ' } }] });
    await expect(callDeepSeek('Evidence', 'Question')).rejects.toThrow('MODEL_EMPTY_RESPONSE');
  });
  it('returns only final content, never reasoning text', async () => {
    h.create.mockResolvedValue({ choices: [{
      message: { content: 'Supported answer.', reasoning_content: 'Private intermediate text.' },
      finish_reason: 'stop',
    }] });
    expect(await callDeepSeek('Evidence', 'Question')).toMatchObject({ text: 'Supported answer.' });
    expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('Private intermediate text.');
  });
  it('never treats reasoning-only output as an answer or extracted keywords', async () => {
    h.create.mockResolvedValue({ choices: [{
      message: { content: '', reasoning_content: 'Speculative keywords' }, finish_reason: 'stop',
    }] });
    await expect(callDeepSeek('Evidence', 'Question')).rejects.toThrow('MODEL_EMPTY_RESPONSE');
    expect(await extractKeywords('ANC coalitions?')).toBe('anc coalitions');
  });
  it('does not route a content-filtered response to another provider', async () => {
    h.create.mockResolvedValue({ choices: [{ message: { content: '' }, finish_reason: 'content_filter' }] });
    await expect(generatePulseAnswer('Evidence', 'Question')).rejects.toThrow('MODEL_CONTENT_BLOCKED');
    expect(h.gemini).not.toHaveBeenCalled();
  });
  it('requires the dedicated key without making a request', async () => {
    vi.stubEnv('AZURE_OPENAI_API_KEY', '');
    await expect(callDeepSeek('Evidence', 'Question')).rejects.toThrow('AZURE_OPENAI_API_KEY_MISSING');
    expect(h.create).not.toHaveBeenCalled();
  });
});
