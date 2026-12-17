import { describe, expect, it, vi } from 'vitest';
import { discoveryDataApi } from '../azure/scheduler/src/discovery/data-api';
import { DISCOVERY_BATCH_SIZE, loadPublishedRegistry, runEntityDiscovery,
  type DiscoveryResult, type DiscoveryStore } from '../azure/scheduler/src/discovery/worker';
import { decodeCompactRecord } from '../lib/entities/discovery-v2/compact';
import { EXTRACTION_VERSION } from '../lib/entities/discovery-v2/extract';
import { RESOLVER_VERSION, resolveOfficePhrases } from '../lib/entities/discovery-v2/resolve';

const authorityKey = 'a'.repeat(64);
const revision = 'b'.repeat(64);
const canonicalId = 'f1fb22dd-3ddd-40a7-9288-b8a5d76b18cb';
const registry = {
  revision, policeReviewUntil: '2026-12-09',
  input: {
    members: [{ authorityKey, officialName: 'Nandi Example', rosterName: 'Nandi Example', party: 'Example Party' }],
    cabinet: [{ name: 'Nandi Example', office: 'minister', portfolio: 'Finance', personKey: authorityKey }],
    police: [{ personName: 'Acting Example', office: 'Minister of Police', status: 'acting',
      personKey: null, effectiveDate: null, departureDate: null }],
    heads: [], cabinetCapturedOn: '2026-12-01', policeVerifiedOn: '2026-12-01', headsVerifiedOn: '2026-12-01',
  },
  canonicalIds: { ['mp:' + authorityKey]: canonicalId, 'office:acting-example': '24b94367-98dc-47ce-8bc9-22957dd67703' },
};

function record(index: number, source: 'articles' | 'official_document_versions' = 'articles') {
  return { jobId: String(index), source, recordId: String(index), sourceDate: '2026-12-09',
    text: 'Nandi Example spoke.', error: null };
}

function fixture(items: unknown[]) {
  const pending = new Map(items.map(item => [(item as ReturnType<typeof record>).jobId, item]));
  const done = new Map<string, DiscoveryResult>();
  const claimed = new Map<string, Set<string>>();
  const store = {
    readRegistry: vi.fn<DiscoveryStore['readRegistry']>(async () => registry),
    claim: vi.fn<DiscoveryStore['claim']>(async (token, limit) => {
      const rows = [...pending.entries()].slice(0, limit);
      claimed.set(token, new Set(rows.map(([jobId]) => jobId)));
      return rows.map(([, row]) => row);
    }),
    finish: vi.fn<DiscoveryStore['finish']>(async (token, receiptRevision, results) => {
      expect(receiptRevision).toBe(revision);
      for (const result of results) {
        expect(claimed.get(token)?.has(result.jobId)).toBe(true);
        expect(done.has(result.jobId)).toBe(false);
        pending.delete(result.jobId);
        done.set(result.jobId, result);
      }
      const saved = results.filter(result => 'payload' in result).length;
      return { saved, parked: results.length - saved, budgetReached: false };
    }),
  };
  return { store, done, pending };
}

describe('Function App discovery worker', () => {
  it.each([[90 * 86400, 90], [14 * 86400 + 1, 15], [14 * 86400, 14], [1, 1], [0, 0], [-1, 0]])(
    'reports only days remaining for an expiry offset of %i seconds', async (seconds, days) => {
      const now = 1_800_000_000;
      const payload = Buffer.from(JSON.stringify({ exp: now + seconds, private: 'never-emit' })).toString('base64url');
      const token = ['header', payload, 'signature'].join('.');
      const { store } = fixture([]);
      const result = await runEntityDiscovery({ enabled: true, createStore: () => store, token, now: () => now * 1000 });
      expect(result).toMatchObject({ outcome: 'healthy_no_items', tokenDaysLeft: days });
      expect(JSON.stringify(result)).not.toContain(payload);
      expect(JSON.stringify(result)).not.toContain('never-emit');
    });

  it.each([undefined, 'not-a-jwt', 'a.invalid.b', 'a.e30.b'])('keeps invalid expiry metadata out of failure logs', async token => {
    const result = await runEntityDiscovery({ enabled: true, token, createStore: () => { throw new Error('private'); } });
    expect(result).toMatchObject({ outcome: 'failed', tokenDaysLeft: null });
    expect(JSON.stringify(result)).not.toContain('private');
  });


  it('keeps weak evidence without linking and preserves stronger records and the default', async () => {
    for (const tier of [undefined, 'headline', 'medium', 'full'] as const) {
      const { store, done } = fixture([tier ? { ...record(1), lengthTier: tier } : record(1)]);
      const result = await runEntityDiscovery({ enabled: true, lengthTierEnabled: !!tier, createStore: () => store });
      const saved = done.get('1');
      if (!saved || !('payload' in saved)) throw new Error('missing evidence');
      const row = decodeCompactRecord(saved.payload);
      expect(row.lengthTier).toBe(tier);
      expect(result.extractionVersion).toBe(tier ? 'entity-extraction-v2.4' : EXTRACTION_VERSION);
      expect(row.extraction).toBe(result.extractionVersion + '+' + RESOLVER_VERSION);
      if (tier === 'headline') {
        expect(row.entries.every(entry => entry.level !== 'resolved')).toBe(true);
        expect(row.entries[0]).toMatchObject({ level: 'unresolved', ref: null,
          reasons: expect.arrayContaining(['HEADLINE_WEAK_EVIDENCE']) });
      } else expect(row.entries[0].ref).toBe(canonicalId);
    }
  });

  it('reads bounded batches from both sources and replays committed records as a no-op', async () => {
    const { store, done } = fixture(Array.from({ length: 19 }, (_, ix) =>
      record(ix + 1, ix % 2 ? 'articles' : 'official_document_versions')));
    const options = { enabled: true, createStore: () => store };
    expect(await runEntityDiscovery(options)).toMatchObject({
      event: 'scheduler_run', route: 'entityDiscoveryWorker', outcome: 'healthy', batches: 2, claimed: 19, saved: 19,
    });
    expect(store.claim.mock.calls.every(([, limit]) => limit === DISCOVERY_BATCH_SIZE)).toBe(true);
    expect(store.finish.mock.calls.map(([, , results]) => results.length)).toEqual([16, 3]);
    expect(await runEntityDiscovery(options)).toMatchObject({ outcome: 'healthy_no_items', claimed: 0, saved: 0 });
    expect(done.size).toBe(19);
  });

  it('stamps both versions and resolves to the published canonical ID', async () => {
    const { store, done } = fixture([record(1, 'official_document_versions')]);
    const result = await runEntityDiscovery({ enabled: true, createStore: () => store });
    expect(result).toMatchObject({ extractionVersion: EXTRACTION_VERSION, resolverVersion: RESOLVER_VERSION });
    const saved = done.get('1');
    expect(saved).toHaveProperty('payload');
    if (!saved || !('payload' in saved)) throw new Error('missing compact payload');
    const row = decodeCompactRecord(saved.payload);
    expect(row).toMatchObject({
      source: 'official_document_versions', recordId: '1', extraction: EXTRACTION_VERSION + '+' + RESOLVER_VERSION,
      entries: [expect.objectContaining({ ref: canonicalId, spans: [[0, 'Nandi Example'.length]] })],
    });
    expect(JSON.stringify({ result, payload: saved.payload })).not.toContain(record(1).text);
  });

  it('keeps the published Police term within the source review window', () => {
    const published = loadPublishedRegistry(registry);
    const text = 'The Police Minister spoke.';
    const findOffice = (date: string) => resolveOfficePhrases(published.registry, { date, text })[0].resolution;
    expect(findOffice('2026-12-09')).toMatchObject({ level: 'resolved', personId: registry.canonicalIds['office:acting-example'] });
    expect(findOffice('2026-12-10')).toMatchObject({ level: 'unresolved' });
  });

  it('leaves work pending for the next tick after four batches', async () => {
    const { store, pending } = fixture(Array.from({ length: 65 }, (_, ix) => record(ix + 1)));
    expect(await runEntityDiscovery({ enabled: true, createStore: () => store }))
      .toMatchObject({ batches: 4, claimed: 64, saved: 64 });
    expect(pending.size).toBe(1);
  });

  it('parks a poisoned record and keeps its batch moving', async () => {
    const { store, done } = fixture([record(1), { ...record(2), sourceDate: 'not-a-date' }, record(3)]);
    expect(await runEntityDiscovery({ enabled: true, createStore: () => store }))
      .toMatchObject({ outcome: 'warning', reason: 'records_parked', saved: 2, parked: 1 });
    expect(done.get('2')).toEqual({ jobId: '2', error: 'source_invalid' });
  });

  it('does not initialise the store when the worker is disabled', async () => {
    const createStore = vi.fn(() => fixture([]).store);
    expect(await runEntityDiscovery({ enabled: false, createStore })).toMatchObject({ outcome: 'disabled', claimed: 0 });
    expect(createStore).not.toHaveBeenCalled();
  });

  it('refuses a missing registry or canonical binding before claiming records', async () => {
    const { store } = fixture([record(1)]);
    store.readRegistry.mockResolvedValueOnce(null);
    expect(await runEntityDiscovery({ enabled: true, createStore: () => store }))
      .toMatchObject({ outcome: 'failed', reason: 'registry_unavailable', claimed: 0 });
    expect(store.claim).not.toHaveBeenCalled();
    expect(() => loadPublishedRegistry({ ...registry, canonicalIds: {} })).toThrow('DISCOVERY_REGISTRY_BINDINGS_INVALID');
  });

  it('stops when the storage budget has been reached', async () => {
    const { store, done, pending } = fixture([record(1)]);
    store.finish.mockResolvedValueOnce({ saved: 0, parked: 0, budgetReached: true });
    expect(await runEntityDiscovery({ enabled: true, createStore: () => store }))
      .toMatchObject({ outcome: 'warning', reason: 'storage_budget', claimed: 1, saved: 0 });
    expect(done.size).toBe(0);
    expect(pending.size).toBe(1);
  });

  it('calls only the scoped Data API RPCs over HTTPS and refuses redirects', async () => {
    const request = vi.fn<typeof fetch>(async () => Response.json([]));
    const store = discoveryDataApi({ DISCOVERY_DATA_API_URL: 'https://data.example.test/rest/v1', DISCOVERY_DATA_API_TOKEN: 'fixture' }, request);
    const signal = new AbortController().signal;
    await store.readRegistry(signal);
    await store.claim('fixture-token', 16, signal);
    await store.finish('fixture-token', revision, [{ jobId: '1', error: 'source_missing' }], signal);
    expect(request.mock.calls.map(([url, options]) => [url, options?.method, options?.redirect])).toEqual([
      ['https://data.example.test/rest/v1/rpc/m3_discovery_registry', 'POST', 'error'],
      ['https://data.example.test/rest/v1/rpc/m3_discovery_claim', 'POST', 'error'],
      ['https://data.example.test/rest/v1/rpc/m3_discovery_finish', 'POST', 'error'],
    ]);
    expect(() => discoveryDataApi({ DISCOVERY_DATA_API_URL: 'http://data.example.test', DISCOVERY_DATA_API_TOKEN: 'fixture' }, request))
      .toThrow('DISCOVERY_API_CONFIG');
  });
});
