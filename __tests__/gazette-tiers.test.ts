import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { gazetteTiers } from '../scripts/gazette-tiers';

const snapshot = (documents: unknown[], readOnly = 'on') => Buffer.from(JSON.stringify({ read_only: readOnly, documents }));
const notice = (native_id: string, title: string | null) => ({ source_key: 'govza-notices', native_id, title });

describe('gazette tier file', () => {
  it('binds every notice to the snapshot bytes and its title hash', () => {
    const bytes = snapshot([
      notice('/documents/notices/a', 'Electoral Act: Municipal by-elections'),
      notice('/documents/notices/b', 'Customs and Excise Act: Amendment of Schedule No. 1'),
    ]);
    const result = gazetteTiers(bytes);
    expect(result.snapshot_sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(result.tiers.map(row => row.tier)).toEqual(['political', 'routine']);
    expect(result.tiers[0]!.title_sha256).toBe(createHash('sha256').update('Electoral Act: Municipal by-elections').digest('hex'));
    expect(result.counts).toEqual({ political: 1, policy: 0, routine: 1, unclassified: 0 });
  });

  it('refuses a writable snapshot, another source, duplicates and missing titles', () => {
    expect(() => gazetteTiers(snapshot([], 'off'))).toThrow('READ_ONLY_SNAPSHOT_REQUIRED');
    expect(() => gazetteTiers(snapshot([{ ...notice('/x', 'T'), source_key: 'madlanga-media' }]))).toThrow('DOCUMENT_SOURCE_SCOPE');
    expect(() => gazetteTiers(snapshot([notice('/x', 'T'), notice('/x', 'U')]))).toThrow('DUPLICATE_NATIVE_ID');
    expect(() => gazetteTiers(snapshot([notice('/x', null)]))).toThrow('GAZETTE_TITLE_MISSING');
  });
});
