import { beforeEach, expect, it, vi } from 'vitest';
import { discoverOfficial, officialDownloads } from '@/lib/official-documents/catalogues';

const fetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/official-documents/http', async original => ({
  ...await original<typeof import('@/lib/official-documents/http')>(), publisherFetch: fetch,
}));
beforeEach(() => { fetch.mockReset(); });

it.each(['OFFICIAL_TIMEOUT', 'OFFICIAL_HTTP_FAILED'])('retries only the failed gazette index request on %s', async code => {
  const page = Buffer.from('<table><tbody><tr><td class="gazettetitle"><a href="/documents/notices/1">Notice</a></td></tr></tbody></table>');
  fetch.mockResolvedValueOnce(page).mockRejectedValueOnce(new Error(code)).mockResolvedValue(page);
  const result = await discoverOfficial('govza-notices', Date.now()+200_000);
  expect(result.records).toHaveLength(1);
  expect(fetch.mock.calls.map(([url]) => new URL(url).searchParams.get('page'))).toEqual(['0','1','1','2']);
});

it.each([[200_000,2],[59_999,1]])('limits commission discovery attempts with %i ms available', async (budget, attempts) => {
  fetch.mockRejectedValue(new Error('OFFICIAL_TIMEOUT'));
  await expect(discoverOfficial('madlanga-media', Date.now()+budget)).rejects.toThrow('OFFICIAL_TIMEOUT');
  expect(fetch).toHaveBeenCalledTimes(attempts);
});

it('rechecks remaining time after the failed attempt', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  try {
    fetch.mockImplementation(() => { clock.mockReturnValue(20_000); throw new Error('OFFICIAL_TIMEOUT'); });
    await expect(discoverOfficial('madlanga-media', 79_999)).rejects.toThrow('OFFICIAL_TIMEOUT');
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});

it('never retries a document detail request', async () => {
  fetch.mockRejectedValue(new Error('OFFICIAL_TIMEOUT'));
  await expect(officialDownloads({source_key:'govza-notices', native_id:'1', metadata_sha256:'x',
    metadata:{source_url:'https://www.gov.za/documents/notices/1',title:'Notice',listing_url:'',publication_date:null,date_basis:'unknown'}},
  Date.now()+200_000)).rejects.toThrow('OFFICIAL_TIMEOUT');
  expect(fetch).toHaveBeenCalledTimes(1);
});
