import { createClient } from '@supabase/supabase-js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { appointmentHarness } from '../entity-appointment-proof/harness';
import { corpusSourceFor, observeCorpusSource } from '@/lib/entities/corpus-discovery';
import { createEntityEvidenceRepository } from '@/lib/entities/repository';

/** Positive passage and its publication clock are synthetic controls. Appointment proof uses retained official sources. */
export function tenureHarness() {
  const base = appointmentHarness('godongwana');
  const passage = '🔥 The Minister of Finance Enoch Godongwana presented the synthetic historical test statement.';
  const state = { row: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', source_url: 'https://source.test/historical-fixture.pdf',
    content: passage, published_at: '2023-03-15T10:00:00Z' as string | null, page_start: 7, page_end: 8 }, deleted: false };
  let observations = Array.from(observeCorpusSource(corpusSourceFor('knowledge_chunks', state.row)!));
  const calls: Array<{ path: string; params: URLSearchParams }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input)); calls.push({ path: url.pathname, params: url.searchParams });
    if (url.pathname.endsWith('/entity_discovery_observations')) return Response.json(observations.slice(0, Number(url.searchParams.get('limit') ?? '25')).map(payload => ({ payload })));
    if (url.pathname.endsWith('/knowledge_chunks')) return Response.json(state.deleted ? [] : [state.row]);
    return base.transport(input, init);
  };
  const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
  return { ...base, db, transport, repository: createEntityEvidenceRepository(db), passage, sourceState: state, reads: calls,
    restage() { observations = Array.from(observeCorpusSource(corpusSourceFor('knowledge_chunks', state.row)!)); },
    useUndatedLiveChunk() {
      state.row = JSON.parse(readFileSync(resolve(__dirname, 'undated-live-chunk.json'), 'utf8'));
      observations = Array.from(observeCorpusSource(corpusSourceFor('knowledge_chunks', state.row)!));
    },
  };
}
