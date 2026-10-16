import { describe, expect, it, vi } from 'vitest';
import { createDecisionClient } from '@/lib/entities/decision-client';

const config = { endpoint: 'https://example.services.ai.azure.com/providers/microsoft/v1/systemone',
  deployment: 'Decision-1', apiKey: 'test-only-key', timeoutMs: 100 };
const question = { instructions: 'Does the source supply an explicit date?',
  criteria: { yes: 'Explicit effective date', unknown: 'No explicit date' } };
const valid = () => ({ answers: { decision: { type: 'choice', choice: 'unknown',
  probabilities: { yes: 0.1, unknown: 0.9 }, confidence: 0.8 } }, usage: { input_tokens: 80, output_tokens: 1 } });

describe('bounded background decision client', () => {
  it('uses the separate full endpoint and exact deployment without authorizing publication', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(valid()));
    const result = await createDecisionClient(config, fetcher).assess('No date is given.', question);
    expect(result.choice).toBe('unknown');
    expect(result.clientVisible).toBe(false);
    expect(result.usage.input_tokens).toBe(80);
    expect(fetcher).toHaveBeenCalledOnce();
    const [url, options] = fetcher.mock.calls[0];
    expect(url).toBe(config.endpoint);
    expect(options?.redirect).toBe('error');
    expect(JSON.parse(String(options?.body)).model).toBe('Decision-1');
  });
  it.each([config.endpoint.replace('https:', 'http:'),
    'https://example.com/providers/microsoft/v1/systemone',
    config.endpoint + '?secret=value', 'https://user:password@example.services.ai.azure.com/providers/microsoft/v1/systemone',
    'https://example.services.ai.azure.com/wrong'])('rejects an unsafe endpoint %s', endpoint => {
    expect(() => createDecisionClient({ ...config, endpoint })).toThrow('INVALID_DECISION_CONFIG');
  });
  it('bounds input before any request', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(createDecisionClient(config, fetcher).assess('x'.repeat(12000), question)).rejects.toThrow('DECISION_INPUT_TOO_LARGE');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('never retries a throttled call or exposes its response body', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('private server detail', { status: 429 }));
    await expect(createDecisionClient(config, fetcher).assess('Source text', question)).rejects.toThrow('DECISION_HTTP_429');
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('propagates a deadline to the transport', async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    await expect(createDecisionClient(config, fetcher).assess('Source text', question)).rejects.toThrow();
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });
  it('does not request when already cancelled', async () => {
    const fetcher = vi.fn<typeof fetch>();
    await expect(createDecisionClient(config, fetcher).assess('Source text', question, AbortSignal.abort())).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each(['choice', 'probabilities', 'sum'])('rejects malformed %s', async field => {
    const data = valid();
    if (field === 'choice') data.answers.decision.choice = 'invented';
    else if (field === 'probabilities') Object.assign(data.answers.decision.probabilities, { invented: 0.1 });
    else data.answers.decision.probabilities.yes = 0.9;
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json(data));
    await expect(createDecisionClient(config, fetcher).assess('Source text', question)).rejects.toThrow('INVALID_DECISION_OPTIONS');
  });
  it('rejects oversized responses', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('x'.repeat(65537)));
    await expect(createDecisionClient(config, fetcher).assess('Source text', question)).rejects.toThrow('DECISION_RESPONSE_TOO_LARGE');
  });
  it('does not expose malformed response content in errors', async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('private diagnostic content'));
    await expect(createDecisionClient(config, fetcher).assess('Source text', question)).rejects.toThrow('INVALID_DECISION_RESPONSE');
  });
});
