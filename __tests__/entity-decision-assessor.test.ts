import { describe, it, expect, vi } from 'vitest';
import { createDecisionAssessor } from '../lib/entities/decision-assessor';
const question = { instructions: 'Classify supplied evidence', criteria: { yes: 'Supported', no: 'Unsupported' } };
const version = 'a'.repeat(64);
const result = { type: 'choice' as const, choice: 'yes', probabilities: { yes: 1, no: 0 },
  usage: { input_tokens: 5, output_tokens: 1 }, latencyMs: 1, deployment: 'test', clientVisible: false as const };
describe('background decision assessments', () => {
  it('coalesces identical work and isolates returned objects', async () => {
    const assess = vi.fn(async () => structuredClone(result));
    const service = createDecisionAssessor({ assess });
    const values = await Promise.all([service.assess('text', question, version), service.assess('text', question, version)]);
    values[0].probabilities.yes = 0;
    expect((await service.assess('text', question, version)).probabilities.yes).toBe(1);
    expect(assess).toHaveBeenCalledTimes(1);
  });
  it('invalidates when source, rubric, text or expiry changes', async () => {
    let now = 0;
    const assess = vi.fn(async () => structuredClone(result));
    const service = createDecisionAssessor({ assess }, { now: () => now, ttlMs: 10 });
    await service.assess('text', question, version);
    await service.assess('text', question, 'b'.repeat(64));
    await service.assess('text', { ...question, instructions: 'Different criteria' }, version);
    await service.assess('different', question, version);
    now = 11;
    await service.assess('text', question, version);
    expect(assess).toHaveBeenCalledTimes(5);
  });
  it('bounds concurrency and queue admission', async () => {
    const releases: Array<() => void> = [];
    const assess = vi.fn(async () => { await new Promise<void>(resolve => releases.push(resolve)); return result; });
    const service = createDecisionAssessor({ assess }, { concurrency: 1, maxEntries: 2 });
    const first = service.assess('one', question, version);
    const second = service.assess('two', question, version);
    await expect(service.assess('three', question, version)).rejects.toThrow('DECISION_QUEUE_FULL');
    expect(assess).toHaveBeenCalledTimes(1);
    releases.shift()!(); await first;
    expect(assess).toHaveBeenCalledTimes(2);
    releases.shift()!(); await second;
  });
  it('does not cache failures or retry automatically', async () => {
    const assess = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(result);
    const service = createDecisionAssessor({ assess });
    await expect(service.assess('text', question, version)).rejects.toThrow('offline');
    expect(assess).toHaveBeenCalledTimes(1);
    await service.assess('text', question, version);
    expect(assess).toHaveBeenCalledTimes(2);
  });
  it('rejects invalid limits and unversioned evidence', async () => {
    expect(() => createDecisionAssessor({ assess: vi.fn() }, { concurrency: 0 })).toThrow();
    await expect(createDecisionAssessor({ assess: vi.fn() }).assess('text', question, '')).rejects.toThrow('INVALID_EVIDENCE_VERSION');
  });
});
