import { describe, expect, it, vi } from 'vitest';
import { retrieveWithEntityEvidence } from '@/lib/entities/retrieval';
import type { EntityEvidenceRepository } from '@/lib/entities/evidence';

function repository(): EntityEvidenceRepository {
  return {
    loadIdentitySource: vi.fn().mockResolvedValue(null),
    loadIdentitySourcesForName: vi.fn().mockResolvedValue({ complete: true, sources: [] }),
    loadPassageMentions: vi.fn().mockResolvedValue([]),
  };
}
const key = 'a'.repeat(64);

describe('content retrieval with optional identity evidence', () => {
  it('preserves untagged content unchanged when an identity is unknown', async () => {
    const content = [{ text: 'Relevant unallocated passage', page: 3 }];
    const searchContent = vi.fn().mockResolvedValue(content);
    const result = await retrieveWithEntityEvidence({ searchContent, repository: repository(), identityKeys: [key], now: Date.now() });
    expect(result.content).toBe(content);
    expect(result.entityEvidence).toEqual([]);
    expect(searchContent).toHaveBeenCalledExactlyOnceWith();
  });

  it('preserves content when identity storage fails', async () => {
    const repo = repository();
    vi.mocked(repo.loadIdentitySource).mockRejectedValue(new Error('offline'));
    const result = await retrieveWithEntityEvidence({ searchContent: async () => ['passage'], repository: repo, identityKeys: [key], now: Date.now() });
    expect(result).toEqual({ content: ['passage'], entityEvidence: [], enrichmentStatus: 'unavailable' });
  });

  it('bounds waiting without waiting for a stuck lookup or changing content', async () => {
    const repo = repository();
    vi.mocked(repo.loadIdentitySource).mockImplementation(() => new Promise(() => {}));
    const result = await retrieveWithEntityEvidence({ searchContent: async () => ['passage'], repository: repo, identityKeys: [key], now: Date.now(), timeoutMs: 5 });
    expect(result).toEqual({ content: ['passage'], entityEvidence: [], enrichmentStatus: 'timed_out' });
    expect(vi.mocked(repo.loadIdentitySource).mock.calls[0][1]?.aborted).toBe(true);
  });

  it('does not conceal content retrieval failures behind entity results', async () => {
    await expect(retrieveWithEntityEvidence({ searchContent: async () => { throw new Error('content failed'); }, repository: repository(), identityKeys: [key], now: Date.now() })).rejects.toThrow('content failed');
  });

  it('deduplicates and bounds identity fan-out', async () => {
    const repo = repository();
    await retrieveWithEntityEvidence({ searchContent: async () => [], repository: repo, identityKeys: [key, key, 'invalid', ...'bcdef'.split('').map(c => c.repeat(64))], now: Date.now() });
    expect(repo.loadIdentitySource).toHaveBeenCalledTimes(4);
  });

  it('skips entity storage when there are no valid identities', async () => {
    const repo = repository();
    const result = await retrieveWithEntityEvidence({ searchContent: async () => [], repository: repo, identityKeys: ['invalid'], now: Date.now() });
    expect(result.enrichmentStatus).toBe('not_requested');
    expect(repo.loadIdentitySource).not.toHaveBeenCalled();
  });
});
