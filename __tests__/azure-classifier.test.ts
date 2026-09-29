import { beforeEach, expect, it, vi } from 'vitest';
const h = vi.hoisted(() => ({ create: vi.fn(), config: vi.fn() }));
vi.mock('openai', () => ({ default: class { constructor(config: unknown) { h.config(config); } chat = { completions: { create: h.create } }; } }));
import { classifyWithLLM } from '@/lib/ai/classifier';
beforeEach(() => { vi.resetAllMocks(); vi.stubEnv('AZURE_OPENAI_API_KEY', 'fixture'); });
it('uses paid Foundry with bounded retries and preserves the classification contract', async () => {
  const output = { entities: ['African National Congress'], sentiment: 0, topics: ['elections'], isRelevant: true };
  h.create.mockResolvedValue({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] });
  expect(await classifyWithLLM('ANC announcement', 'Election programme')).toEqual(output);
  expect(h.config).toHaveBeenCalledWith(expect.objectContaining({ baseURL: 'https://openpulse1-2-resource.services.ai.azure.com/openai/v1', timeout: 15000, maxRetries: 0 }));
  expect(h.create.mock.calls[0][0].model).toBe('DeepSeek-V4.1-Flash');
});
it('keeps confident keyword decisions deterministic without a provider call', async () => {
  await classifyWithLLM('news', 'content', undefined, 0.8); expect(h.create).not.toHaveBeenCalled();
});
it.each([{}, {entities: [], topics: [], sentiment: 2, isRelevant: true}, {entities: [3], topics: [], sentiment: 0, isRelevant: true}])('rejects malformed decisions instead of storing them', async output => {
  h.create.mockResolvedValue({ choices: [{ message: { content: JSON.stringify(output) } }] });
  await expect(classifyWithLLM('news', 'content')).rejects.toThrow('CLASSIFIER_OUTPUT_INVALID');
});
it('fails closed when the paid provider is unconfigured', async () => {
  vi.stubEnv('AZURE_OPENAI_API_KEY', ''); await expect(classifyWithLLM('news', 'content')).rejects.toThrow('CLASSIFIER_CONFIGURATION_MISSING'); expect(h.create).not.toHaveBeenCalled();
});
