import { beforeEach, expect, it, vi } from 'vitest';

const create = vi.hoisted(() => vi.fn());
vi.mock('openai', () => ({ default: class { embeddings = { create }; } }));
import { embedBatch } from '../lib/knowledge/embed';

beforeEach(() => { create.mockReset(); });

it('sends the complete prepared document to the provider, including evidence beyond 8000 characters', async () => {
  const text = 'Source evidence '.repeat(720) + 'Final printed total: 45941';
  create.mockResolvedValue({ data: [{ index: 0, embedding: [0.25] }] });
  expect(await embedBatch([text])).toEqual([[0.25]]);
  expect(create.mock.calls[0][0].input).toEqual([text]);
  expect(create.mock.calls[0][0].input[0]).toContain('Final printed total: 45941');
});

it('surfaces a provider length rejection without retrying with truncated source text', async () => {
  const text = 'Full source '.repeat(900);
  const error = Object.assign(new Error('input too long'), { status: 400 });
  create.mockRejectedValue(error);
  await expect(embedBatch([text])).rejects.toThrow('input too long');
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.calls[0][0].input).toEqual([text]);
});
