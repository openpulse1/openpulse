import { expect, it } from 'vitest';
import { catalogueRequest, readDocumentPresence, missingDocumentEvidenceResponse } from '@/lib/knowledge/catalogue';
import type { createServiceClient } from '@/lib/supabase/server';

function database(pages: Array<unknown[] | Error>) {
  let page = 0;
  const q = { select: () => q, eq: () => q, order: () => q, range: () => q,
    abortSignal: async () => { const data = pages[page++] ?? []; return data instanceof Error ? { error: data, data: null } : { data, error: null }; } };
  return { from: () => q } as unknown as ReturnType<typeof createServiceClient>;
}
const title = 'ActionSA 2026 Local Government Elections Manifesto';
it('separates a stored document from a failed passage search', async () => {
  const presence = await readDocumentPresence(database([[{ source_title: title, document_type: 'manifesto' }]]), 'Action SA 2026 manifesto water');
  expect(presence).toEqual({ status: 'complete', matching_titles: [title] });
  expect(missingDocumentEvidenceResponse(presence)).toContain('contains 1 matching manifesto document');
  expect(missingDocumentEvidenceResponse(presence)).not.toContain('no reviewed');
});
it('does not establish absence from a failed or partially paginated read', async () => {
  for (const pages of [[new Error('unavailable')], [Array.from({ length: 1000 }, () => ({ source_title: title })), new Error('second page')]]) {
    const presence = await readDocumentPresence(database(pages), 'ActionSA 2026 manifesto water');
    expect(presence.status).toBe('unavailable');
    expect(missingDocumentEvidenceResponse(presence)).toContain('could not verify');
  }
});
it('a complete read distinguishes an absent reviewed cycle from present other cycles', async () => {
  const presence = await readDocumentPresence(database([[{ source_title: title }]]), 'ActionSA 2021 manifesto');
  expect(presence).toEqual({ status: 'complete', matching_titles: [] });
  expect(missingDocumentEvidenceResponse(presence)).toContain('no reviewed manifesto edition matching');
});
it('deduplicates chunks and never uses their count as the document count', async () => {
  const presence = await readDocumentPresence(database([Array.from({ length: 1000 }, () => ({ source_title: title })), [{ source_title: title }]]), 'ActionSA 2026 manifesto');
  expect(presence.matching_titles).toEqual([title]);
});


it('recognizes the exact inventory paraphrase without treating content questions as inventory', () => {
  expect(catalogueRequest('Which 2026 election manifestos are stored in PULSE? List every stored party and edition.'))
    .toEqual({ manifestosOnly: true, years: ['2026'] });
  expect(catalogueRequest('List every stored local government manifesto')).toEqual({ manifestosOnly: true, years: [] });
  for (const query of ['Compare 2026 manifestos', 'What do the 2026 manifestos say about water?', 'Which party has a good policy?']) {
    expect(catalogueRequest(query)).toBeNull();
  }
});
