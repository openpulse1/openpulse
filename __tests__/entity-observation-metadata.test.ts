import { describe, it, expect } from 'vitest';
import { sha256 } from '../lib/entities/discovery';
import { createObservation } from '../lib/entities/observations';
import { parseStoredObservation } from '../lib/entities/connections';
const text = 'Democratic Alliance published a statement.';
const input = { sourceIdentity: 'knowledge_chunks', sourceRecordId: '60000000-0000-4000-8000-000000000001:0', sourceUrl: 'https://fixture.invalid/report',
    sourceClass: 'document' as const, text, sourceSha256: sha256(text), contentSha256: sha256(text), name: 'Democratic Alliance', start: 0, end: 19,
    pageStart: 1, pageEnd: 2, publishedAt: '2026-10-15T00:00:00Z', extractionVersion: 'literal-extracted-names-v1' };
describe('versioned citation metadata', () => {
    it('normalizes equivalent instants to the same immutable observation', () => {
        expect(createObservation(input)).toEqual(createObservation({ ...input, publishedAt: '2026-10-15T02:00:00+02:00' }));
    });
    it.each([{ sourceUrl: 'https://fixture.invalid/correction' }, { pageStart: 2, pageEnd: 3 }, { publishedAt: '2026-10-14T00:00:00Z' }, { sourceClass: 'parliament' as const }])('changes identity when citation metadata changes: %j', change => {
        expect(createObservation({ ...input, ...change }).id).not.toBe(createObservation(input).id);
    });
    it('continues to reconstruct preserved legacy records and rejects changed metadata', () => {
        const old = createObservation(input, 'entity-discovery-v1');
        expect(parseStoredObservation(old)).toEqual(old);
        const current = createObservation(input);
        expect(parseStoredObservation(current)).toEqual(current);
        expect(() => parseStoredObservation({ ...current, pageStart: 2, pageEnd: 3 })).toThrow();
    });
});
