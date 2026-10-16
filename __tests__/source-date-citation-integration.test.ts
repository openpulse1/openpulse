import { afterEach, expect, it, vi } from 'vitest';
import { hydrateCitations } from '@/lib/knowledge/hydrate-citations';
import { chunkProvenanceSchema } from '@/lib/knowledge/provenance';
import { resolveSourceDate } from '@/lib/knowledge/source-date-evidence';
import { createFakeKnowledgeClient, type KnowledgeRowFixture } from './document-retrieval-harness';
import rows from './fixtures/source-date/live-chunks.json';

afterEach(() => vi.unstubAllEnvs());
const original = { ...rows[0], source_provenance: chunkProvenanceSchema.parse(rows[0].source_provenance), published_at: null as string | null };
const results = (row = original) => [{ id: row.id, content: row.content, source: row.source_title, source_type: row.document_type, chunk_index: row.chunk_index }];
const client = (row = original) => createFakeKnowledgeClient([row as unknown as KnowledgeRowFixture]).client;

it('adds exact release proof and physical pages without changing stored publication or source provenance', async () => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', 'true');
  const [value] = await hydrateCitations(client() as never, results());
  expect(value.published_at).toBeNull();
  expect(value.source_provenance?.publication_date).toBeNull();
  expect(value.source_date_evidence?.publication_date).toBe('2022-04-29');
  expect(value.section).toContain('Original PDF pages 119, 120');
  expect(value.section).toContain('The report is available on the Presidency website.');
  expect(value.section).toContain('dates and roles of events described in it require their own evidence');
  expect(value.content).toBe(rows[0].content);
});
it('keeps the new evidence off by default', async () => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', 'false');
  const [value] = await hydrateCitations(client() as never, results());
  expect(value.source_date_evidence).toBeNull(); expect(value.section).not.toContain('Reported publication day');
});
it('does not acquire proof for an edited document hash', async () => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', 'true');
  const row = structuredClone(original); row.source_provenance.original_sha256 = 'b'.repeat(64);
  const [value] = await hydrateCitations(client(row) as never, results(row));
  expect(value.source_date_evidence?.publication_date_state).toBe('unknown');
  expect(value.section).not.toContain('Reported publication day');
});
it('withdraws concurrently replaced content rather than borrowing its evidence', async () => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', 'true');
  const row = { ...original, content: 'Replacement document' };
  expect(await hydrateCitations(client(row) as never, results())).toEqual([]);
});
it('keeps conflicting source dates explicit and supplies no resolved day', async () => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', 'true');
  const row = structuredClone(original);
  row.source_provenance.publication_date = '2022-05-01';
  row.source_provenance.publication_date_state = 'known'; row.published_at = '2022-05-01T00:00:00Z';
  const [value] = await hydrateCitations(client(row) as never, results(row));
  expect(value.source_date_evidence?.publication_date_state).toBe('conflict');
  expect(value.section).toContain('Publication date evidence conflicts'); expect(value.section).not.toContain('Reported publication day');
  expect(value.published_at).toBe('2022-05-01T00:00:00Z'); expect(value.section).not.toContain('Published: 2022-05-01');
});
it('ignores a caller-supplied date-evidence object', async () => {
  vi.stubEnv('SOURCE_DATE_EVIDENCE_ENABLED', 'false');
  const claimed = resolveSourceDate({ sourceUrl: original.source_url });
  claimed.publication_date = '2020-01-01'; claimed.publication_date_state = 'known';
  const value = { ...results()[0], source_date_evidence: claimed };
  const [hydrated] = await hydrateCitations(client() as never, [value]);
  expect(hydrated.source_date_evidence).toBeNull(); expect(hydrated.section).not.toContain('2020-01-01');
});
