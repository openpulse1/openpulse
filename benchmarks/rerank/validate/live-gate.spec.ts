import { describe, expect, it, vi } from 'vitest';
import { assertAgreementInPlace, liveTransport, readLiveGate, type Availability } from '../src/transport';
import { assertLabelsReady, ORIGINAL_LABEL_HASHES } from '../src/labels';
import { liveRequested } from '../run/live-flag';
import { pathIn, readJson, type Manifest } from '../src/io';
import * as io from '../src/io';

const open = { RERANK_LIVE: '1', RERANK_AGREEMENT_CONFIRMED: 'cohere.rerank-v3-5:0', RERANK_SPEND_CAP_UNITS: '500' };
const reader = (a: Partial<Availability>) => ({ read: async () => ({
  agreementStatus: 'AVAILABLE', authorizationStatus: 'AUTHORIZED', entitlementAvailability: 'AVAILABLE', regionAvailability: 'AVAILABLE', ...a,
}) });

type TestLabels = { frozen_pool_sha256: string; labels: Array<{ id: string; label: string | null }> };
const invalidLabels: Array<{ name: string; mutate: (file: TestLabels) => void; expected: RegExp }> = [
  { name: 'missing candidate', mutate: (f) => { f.labels.pop(); }, expected: /missing candidate/ },
  { name: 'empty label list', mutate: (f) => { f.labels = []; }, expected: /missing candidate/ },
  { name: 'duplicate candidate', mutate: (f) => { f.labels[1] = { ...f.labels[0] }; }, expected: /duplicate candidate/ },
  { name: 'unknown candidate', mutate: (f) => { f.labels[0].id = 'not-in-the-pool'; }, expected: /unknown candidate/ },
  { name: 'unsupported label', mutate: (f) => { f.labels[0].label = 'relevant-enough'; }, expected: /invalid label/ },
  { name: 'whitespace label', mutate: (f) => { f.labels[0].label = ' '; }, expected: /invalid label/ },
  { name: 'different pool', mutate: (f) => { f.frozen_pool_sha256 = 'different'; }, expected: /different pool/ },
];

describe('live gate', () => {
  it('stays closed without every flag', () => {
    expect(() => readLiveGate({})).toThrow(/RERANK_LIVE=1 is not set/);
    expect(() => readLiveGate({ ...open, RERANK_AGREEMENT_CONFIRMED: undefined })).toThrow(/RERANK_AGREEMENT_CONFIRMED/);
    expect(() => readLiveGate({ ...open, RERANK_AGREEMENT_CONFIRMED: 'amazon.rerank-v1:0' })).toThrow(/must equal cohere.rerank-v3-5:0/);
    for (const cap of ['0', '501', '2.5', 'many']) expect(() => readLiveGate({ ...open, RERANK_SPEND_CAP_UNITS: cap })).toThrow(/1\.\.500/);
    expect(readLiveGate(open)).toEqual({ capUnits: 500 });
  });

  it('refuses the live stage unless the Marketplace agreement ALREADY exists', async () => {
    // An unavailable agreement must refuse independently of the account's live state.
    await expect(assertAgreementInPlace(reader({ agreementStatus: 'NOT_AVAILABLE' }))).rejects.toThrow(/PREFLIGHT_REFUSED: agreement NOT_AVAILABLE/);
    await expect(assertAgreementInPlace(reader({ authorizationStatus: 'NOT_AUTHORIZED' }))).rejects.toThrow(/authorization NOT_AUTHORIZED/);
    await expect(assertAgreementInPlace(reader({ regionAvailability: 'NOT_AVAILABLE' }))).rejects.toThrow(/region NOT_AVAILABLE/);
    await expect(assertAgreementInPlace(reader({}))).resolves.toMatchObject({ agreementStatus: 'AVAILABLE' });
  });

  it('will not construct a live transport from a failed preflight', () => {
    expect(() => liveTransport({ capUnits: 1 }, { agreementStatus: 'NOT_AVAILABLE', authorizationStatus: 'AUTHORIZED', entitlementAvailability: 'AVAILABLE', regionAvailability: 'AVAILABLE' }))
      .toThrow(/LIVE_TRANSPORT_REFUSED/);
  });

  it('keeps the live stage skipped unless RERANK_LIVE=1', () => {
    expect(liveRequested({})).toBe(false);
    expect(liveRequested({ RERANK_LIVE: 'true' })).toBe(false);
    expect(liveRequested({ RERANK_LIVE: '1' })).toBe(true);
    expect(liveRequested(process.env), 'validation must never run with the live flag').toBe(false);
  });

  it('refuses a live run while required labels are incomplete', () => {
    const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
    const read = io.readJson;
    const spy = vi.spyOn(io, 'readJson').mockImplementation(<T>(path: string): T => {
      const data = read<T>(path);
      if (path === pathIn('labels/G1-gauteng-snapshot.json')) {
        const incomplete = structuredClone(data) as { labels: Array<{ label: string | null }> };
        incomplete.labels[0].label = null;
        return incomplete as T;
      }
      return data;
    });
    try {
      expect(() => assertLabelsReady(manifest.pools_sha256)).toThrow(/LABELS_NOT_READY[\s\S]*G1-gauteng-snapshot: 1 of 57 candidates unlabelled/);
    } finally {
      spy.mockRestore();
    }
  });

  it('accepts the completed labels against the frozen pools', () => {
    const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
    expect(() => assertLabelsReady(manifest.pools_sha256)).not.toThrow();
  });

  it('refuses when an original label file differs from its recorded hash', () => {
    const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
    const sha = io.fileSha;
    const spy = vi.spyOn(io, 'fileSha').mockImplementation((p: string) => (p === pathIn('labels/R1-q3r1-frozen.json') ? 'changed' : sha(p)));
    try {
      expect(() => assertLabelsReady(manifest.pools_sha256)).toThrow(/R1-q3r1-frozen: original label file differs from its recorded hash/);
    } finally {
      spy.mockRestore();
    }
  });

  it('records the same original label hashes first recorded on 2026-09-13', () => {
    const recorded = readJson<{ sha256: Record<string, string> }>(pathIn(ORIGINAL_LABEL_HASHES)).sha256;
    const first = readJson<{ label_files_sha256_before_live: Record<string, string> }>(pathIn('labels/extension-v1/manifest.json')).label_files_sha256_before_live;
    expect(recorded).toEqual(first);
    expect(Object.keys(recorded)).toHaveLength(16);
  });

  it.each(invalidLabels)('refuses $name before live preflight', ({ mutate, expected }) => {
    const manifest = readJson<Manifest>(pathIn('frozen/manifest.json'));
    const read = io.readJson;
    const spy = vi.spyOn(io, 'readJson').mockImplementation(<T>(path: string): T => {
      const data = read<T>(path);
      if (path !== pathIn('labels/G1-gauteng-snapshot.json')) return data;
      const changed = structuredClone(data) as TestLabels;
      mutate(changed);
      return changed as T;
    });
    try {
      expect(() => assertLabelsReady(manifest.pools_sha256)).toThrow(expected);
    } finally {
      spy.mockRestore();
    }
  });
});
