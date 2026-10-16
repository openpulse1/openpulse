import { describe, expect, it, vi } from 'vitest';
import { collectParliamentMembers, parseParliamentMembers, validateCollection, PARLIAMENT_POLICY, PARLIAMENT_MEMBERS_URL } from '@/lib/entities/connectors/parliament';
import { verifyRegister, allocateMention, sha256 } from '@/lib/entities/discovery';
import { queryNameForms } from '@/lib/entities/repository';
import { appendEntityEvidence } from '@/lib/entities/runtime';

const timestamp = '2026-10-12T05:00:00.000Z';
const now = Date.parse(timestamp);
function html(count = 1) {
  const members = JSON.stringify({ 'a-d': [{ id: 1, full_name: 'Lindiwe Mokoena', party: 'Example', province: 'Gauteng', national: 0 }] }).replaceAll('"', '&quot;');
  return `<h1>All Members</h1><group-details members="${members}" member-count="${count}"></group-details>`;
}

describe('official directory connector', () => {
  it('verifies identity while leaving unsupported role dates unknown', () => {
    const collection = parseParliamentMembers(html(), timestamp);
    const [decision] = verifyRegister(collection.snapshot, PARLIAMENT_POLICY, collection.receipt, [], now);
    expect(decision.state).toBe('verified');
    expect(decision.profile?.role).toBeNull();
    expect(decision.profile?.evidence.recordText).toContain('party: Example');
    const text = 'Lindiwe Mokoena spoke in Parliament in South Africa.';
    expect(allocateMention([decision.profile!], { text, contentSha256: sha256(text), name: { start: 0, end: 15, text: 'Lindiwe Mokoena' }, context: { start: 0, end: text.length }, publishedAt: timestamp }, now).state).toBe('deferred');
  });
  it('refuses partial rosters, empty pages and changed layout', () => {
    expect(() => parseParliamentMembers(html(2), timestamp)).toThrow('REGISTER_COUNT_MISMATCH');
    expect(() => parseParliamentMembers('<h1>Error</h1>', timestamp)).toThrow('REGISTER_LAYOUT_CHANGED');
  });
  it('reparses the retained source instead of trusting edited parsed fields', () => {
    const collection = parseParliamentMembers(html(), timestamp);
    collection.snapshot.records[0].name = 'Different Person';
    expect(() => validateCollection(collection)).toThrow('REGISTER_ARCHIVE_MISMATCH');
  });
  it('fetches only the fixed source with no redirects and a wall-clock budget', async () => {
    const fetcher = vi.fn().mockResolvedValue({ status: 200, finalUrl: PARLIAMENT_MEMBERS_URL, contentType: 'text/html', body: Buffer.from(html()) });
    expect((await collectParliamentMembers(fetcher, () => now)).snapshot.records).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledWith(PARLIAMENT_MEMBERS_URL, expect.objectContaining({ maxRedirects: 0, totalTimeoutMs: 15000 }));
    fetcher.mockResolvedValue({ status: 200, finalUrl: 'https://other.example', contentType: 'text/html', body: Buffer.from(html()) });
    await expect(collectParliamentMembers(fetcher, () => now)).rejects.toThrow('REGISTER_FETCH_REJECTED');
  });
  it('keeps exact full names available without generating shortened aliases', () => {
    expect(queryNameForms('Who is Lindiwe Mokoena?')).toContain('lindiwe mokoena');
    expect(queryNameForms('Mokoena')).toEqual([]);
    expect(queryNameForms('word '.repeat(1000)).length).toBeLessThanOrEqual(512);
  });
  it('uses spare space only and preserves the baseline byte for byte', () => {
    const collection = parseParliamentMembers(html(), timestamp);
    const profile = verifyRegister(collection.snapshot, PARLIAMENT_POLICY, collection.receipt, [], now)[0].profile!;
    const bundle = { profile, passages: [] };
    const base = 'SOURCE ARTICLE: retained untagged evidence';
    expect(appendEntityEvidence(base, 'question', [bundle], 10)).toBe(base);
    const enriched = appendEntityEvidence(base, 'question', [bundle], 2000);
    expect(enriched.startsWith(base)).toBe(true);
    expect(enriched).toContain('Lindiwe Mokoena');
    expect(enriched).toContain(PARLIAMENT_MEMBERS_URL);
    expect(enriched).toContain('does not establish appointment dates');
  });
});
