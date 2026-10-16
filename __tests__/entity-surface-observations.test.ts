import { describe, expect, it } from 'vitest';
import { observeExtractedNames, type ObservationSource } from '@/lib/entities/surface-observations';
import { sha256 } from '@/lib/entities/discovery';

const source = (text: string): ObservationSource => ({
  sourceIdentity: 'articles', sourceRecordId: 'article-1', sourceUrl: 'https://example.org/article',
  sourceClass: 'news', sourceSha256: sha256(text), text, pageStart: null, pageEnd: null,
  publishedAt: '2026-10-12T00:00:00Z',
});

describe('literal discovery observations', () => {
  it('retains unknown and repeated names without creating client identities', () => {
    const rows = observeExtractedNames(source('New Person spoke. New Person replied.'), ['New Person', 'New Person']);
    expect(rows).toHaveLength(2);
    expect(rows.every(row => row.state === 'unresolved' && row.clientVisible === false)).toBe(true);
    expect(rows[0].id).not.toBe(rows[1].id);
  });
  it('rejects absent names and substring matches', () => {
    expect(observeExtractedNames(source('Annabelle attended.'), ['Anna', 'Invented Person'])).toEqual([]);
  });
  it('preserves Unicode code point offsets and source provenance', () => {
    const input = source('📍 Zoë Dlamini spoke.');
    const [row] = observeExtractedNames(input, ['Zoë Dlamini']);
    expect(row).toMatchObject({ ...input, publishedAt:new Date(input.publishedAt!).toISOString(), start: 2, end: 13, name: 'Zoë Dlamini' });
    expect(observeExtractedNames(input, ['Zoë Dlamini'])).toEqual([row]);
  });
  it('keeps identical passages from separate records distinct', () => {
    const input = source('New Person spoke.');
    const first = observeExtractedNames(input, ['New Person']);
    const second = observeExtractedNames({ ...input, sourceRecordId: 'article-2' }, ['New Person']);
    expect(first[0].id).not.toBe(second[0].id);
  });
  it('preserves party-owned source classification', () => {
    const [row] = observeExtractedNames({ ...source('New Person spoke.'), sourceClass: 'party_statement' }, ['New Person']);
    expect(row.sourceClass).toBe('party_statement');
  });
});
