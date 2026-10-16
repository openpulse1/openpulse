import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadEntityDetailEvidence, loadWatchlistEvidencePreviews, DASHBOARD_EVIDENCE_LIMITS as LIMITS } from '@/lib/entities/dashboard-evidence';
import type { ConnectionRepository, EntityEvidencePage } from '@/lib/entities/connections';
import { ENTITY_ID, OTHER_ENTITY_ID } from './fixtures/entity-connections/cases';
const citation = { connectionId: 'a'.repeat(64), identityKey: 'b'.repeat(64), sourceId: ENTITY_ID,
  name: 'Zoë Dlamini', sourceUrl: 'https://source.test/record', sourceClass: 'document' as const,
  publishedAt: '2026-10-12T10:00:00.000Z', pageStart: 7, pageEnd: 8,
  contextText: '🔥 Zoë Dlamini spoke.', mentionSpan: { start: 2, end: 13, text: 'Zoë Dlamini' }, allocationReason: 'name_and_dated_local_context' as const };
function repository() {
  return { bindAuthority: vi.fn(), storeEvidence: vi.fn(), lookupEntityEvidence: vi.fn<ConnectionRepository['lookupEntityEvidence']>().mockResolvedValue({ citations: [citation], nextCursor: null }) };
}
beforeEach(() => { vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true'); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
describe('bounded dashboard evidence adapter', () => {
  it('preserves exact text, Unicode span, provenance and physical pages', async () => {
    const repo = repository(); const result = await loadEntityDetailEvidence(repo, ENTITY_ID);
    expect(result).toEqual({ citations: [{ connectionId: citation.connectionId, identityKey: citation.identityKey, sourceId: citation.sourceId,
      name: citation.name, sourceUrl: citation.sourceUrl, sourceClass: citation.sourceClass, publishedAt: citation.publishedAt,
      pageStart: 7, pageEnd: 8, passage: citation.contextText, span: citation.mentionSpan }], nextCursor: null });
    expect(repo.lookupEntityEvidence).toHaveBeenCalledWith(ENTITY_ID, 5, null, { signal: expect.any(AbortSignal) });
  });
  it('retains a scan cursor on an empty page rather than claiming there are no later records', async () => {
    const repo = repository(); repo.lookupEntityEvidence.mockResolvedValue({ citations: [], nextCursor: 'cursor' });
    expect(await loadEntityDetailEvidence(repo, ENTITY_ID)).toEqual({ citations: [], nextCursor: 'cursor' });
    expect((await loadWatchlistEvidencePreviews(repo, [ENTITY_ID])).get(ENTITY_ID)).toEqual({ latest: [], previewCount: 0, nextCursor: 'cursor' });
  });
  it('labels returned preview size without claiming total coverage', async () => {
    const repo = repository(); repo.lookupEntityEvidence.mockResolvedValue({ citations: [citation], nextCursor: 'more' });
    const value = (await loadWatchlistEvidencePreviews(repo, [ENTITY_ID])).get(ENTITY_ID)!;
    expect(value.previewCount).toBe(value.latest.length); expect(value.nextCursor).toBe('more'); expect(value).not.toHaveProperty('citationCount');
    expect(repo.lookupEntityEvidence).toHaveBeenCalledWith(ENTITY_ID, 2, null, { signal: expect.any(AbortSignal) });
  });
  it('skips all storage when disabled and when watchlist is empty', async () => {
    const repo = repository(); expect((await loadWatchlistEvidencePreviews(repo, [])).size).toBe(0);
    vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'false'); expect(await loadEntityDetailEvidence(repo, ENTITY_ID)).toBeNull();
    expect((await loadWatchlistEvidencePreviews(repo, [ENTITY_ID])).get(ENTITY_ID)).toBeNull(); expect(repo.lookupEntityEvidence).not.toHaveBeenCalled();
  });
  it('isolates a failed reader without hiding successful evidence for another entity', async () => {
    const repo = repository(); repo.lookupEntityEvidence.mockRejectedValueOnce(new Error('private failure'));
    const result = await loadWatchlistEvidencePreviews(repo, [ENTITY_ID, OTHER_ENTITY_ID]);
    expect(result.get(ENTITY_ID)).toBeNull(); expect(result.get(OTHER_ENTITY_ID)?.previewCount).toBe(1);
    repo.lookupEntityEvidence.mockRejectedValue(new Error('private failure')); expect(await loadEntityDetailEvidence(repo, ENTITY_ID)).toBeNull();
  });
  it('deduplicates IDs and bounds both total lookups and simultaneous readers', async () => {
    vi.useFakeTimers(); const repo = repository(); let active = 0; let peak = 0;
    repo.lookupEntityEvidence.mockImplementation(async () => {
      active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 20)); active--;
      return { citations: [citation], nextCursor: null };
    });
    const ids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const work = loadWatchlistEvidencePreviews(repo, [ids[0], ...ids]);
    await vi.runAllTimersAsync(); const result = await work;
    expect(repo.lookupEntityEvidence).toHaveBeenCalledTimes(10); expect(peak).toBe(3); expect(active).toBe(0);
    expect(new Set(repo.lookupEntityEvidence.mock.calls.map(call => call[0])).size).toBe(10);
    expect(result.get(ids[10])).toBeNull(); expect(result.get(ids[9])?.previewCount).toBe(1);
  });
  it.each(['detail', 'watchlist'] as const)('cancels a timed-out %s reader and removes timers', async target => {
    vi.useFakeTimers(); const repo = repository(); let signal: AbortSignal | undefined;
    repo.lookupEntityEvidence.mockImplementation((id, limit, cursor, options) => {
      signal = options?.signal;
      return new Promise<EntityEvidencePage>((resolve, reject) => { signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }); });
    });
    const work = target === 'detail' ? loadEntityDetailEvidence(repo, ENTITY_ID) : loadWatchlistEvidencePreviews(repo, [ENTITY_ID]);
    const timeout = target === 'detail' ? LIMITS.detailTimeoutMs : LIMITS.watchlistEntityTimeoutMs;
    await vi.advanceTimersByTimeAsync(timeout);
    const result = await work;
    expect(signal?.aborted).toBe(true); expect(vi.getTimerCount()).toBe(0);
    if (result instanceof Map) expect(result.get(ENTITY_ID)).toBeNull(); else expect(result).toBeNull();
  });
  it('bounds the worst-case ten-entity request to four timeout waves', async () => {
    vi.useFakeTimers(); const repo = repository(); const signals: AbortSignal[] = [];
    repo.lookupEntityEvidence.mockImplementation((id, limit, cursor, options) => {
      signals.push(options!.signal!); return new Promise(() => {});
    });
    const ids = Array.from({ length: 10 }, (_, i) => String(i)); let finished = false;
    const work = loadWatchlistEvidencePreviews(repo, ids).then(result => { finished = true; return result; });
    await vi.advanceTimersByTimeAsync(1199); expect(finished).toBe(false);
    await vi.advanceTimersByTimeAsync(1); expect((await work).size).toBe(10);
    expect(signals.every(signal => signal.aborted)).toBe(true); expect(vi.getTimerCount()).toBe(0);
  });
});
