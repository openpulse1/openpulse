import { createClient } from '@supabase/supabase-js';
import { connectionFixtures, ENTITY_ID, OTHER_ENTITY_ID } from '../entity-connections/cases';
import type { ConnectionIdentityRepository } from '@/lib/entities/connections';
import { sha256, stableJson, type RegistrySnapshot } from '@/lib/entities/discovery';

/** Real client and reader with an intercepted database transport; dated evidence is synthetic. */
export function dashboardHarness() {
  const fixture = connectionFixtures();
  const calls: Array<{ table: string; params: URLSearchParams; signal: AbortSignal | null }> = [];
  const state = { mode: 'ok', watchlist: [ENTITY_ID], missingEntity: false };
  const dates = { recent: new Date(Date.now() - 86400000).toISOString(), old: new Date(Date.now() - 10 * 86400000).toISOString() };
  const identities: ConnectionIdentityRepository = {
    async loadIdentitySource() {
      const source = structuredClone(fixture.identity);
      if (state.mode === 'revoked') source.receipt.revoked = true;
      if (state.mode === 'undated') {
        (source.snapshot as RegistrySnapshot).records[0].role = null;
        source.receipt.snapshotSha256 = sha256(stableJson(source.snapshot));
      }
      if (state.mode === 'stale') {
        const snapshot = source.snapshot as RegistrySnapshot;
        snapshot.asOf = snapshot.retrievedAt = '2000-01-01T00:00:00.000Z';
        source.receipt.asOf = source.receipt.retrievedAt = snapshot.retrievedAt;
        source.receipt.snapshotSha256 = sha256(stableJson(snapshot));
      }
      return source;
    },
    async loadIdentitySourcesForName() { return { complete: state.mode !== 'ambiguous', sources: [fixture.identity] }; },
  };
  function entityResponse(url: URL) {
      const id = url.searchParams.get('id');
      if (id?.startsWith('eq.')) return Response.json(state.missingEntity ? null : { id: ENTITY_ID, name: 'Zoë Dlamini', type: 'person' });
      return Response.json([ENTITY_ID, OTHER_ENTITY_ID].filter(key => id?.includes(key)).map(key => ({ id: key, name: key === ENTITY_ID ? 'Zoë Dlamini' : 'Other Person', type: 'person' })));
  }
  function evidenceResponse(table: string, url: URL) {
    if (table === 'entity_authority_bindings') {
      if (state.mode === 'failure') return Response.json({ message: 'private failure' }, { status: 400 });
      return Response.json(url.searchParams.get('entity_id') === 'eq.' + ENTITY_ID ? [{ body: fixture.binding }] : []);
    }
    if (table === 'lookup_nonperson_entity_evidence') return Response.json([{ id: fixture.connection.id, body: fixture.connection, payload: fixture.source.observation, published_at: fixture.connection.publishedAt }]);
    if (table === 'lookup_person_entity_evidence_result') return Response.json({
      rows: [], readiness: { state: 'not_requested', revision: null, reason: null }, diagnostic: null });
    if (table === 'knowledge_chunks') {
      if (state.mode === 'deleted') return Response.json([]);
      return Response.json([{ ...fixture.source.row, ...(state.mode === 'changed' ? { content: 'Corrected source' } : {}) }]);
    }
    throw new Error('UNEXPECTED_DATABASE_REQUEST:' + table);
  }
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const table = url.pathname.split('/').at(-1)!;
    calls.push({ table, params: url.searchParams, signal: init?.signal ?? null });
    if (table === 'client_watchlist') {
      const ids = url.searchParams.get('client_id') === 'eq.client-A' ? state.watchlist : [OTHER_ENTITY_ID];
      return Response.json(ids.map(entity_id => ({ entity_id })));
    }
    if (table === 'entities') return entityResponse(url);
    if (table === 'sentiment_scores') {
      if (url.searchParams.get('select') === 'avg_sentiment') return Response.json({ avg_sentiment: 0.2 });
      return Response.json([
        { entity_id: ENTITY_ID, period_start: dates.old, period_end: dates.old, avg_sentiment: 0.2, sample_count: 2 },
        { entity_id: ENTITY_ID, period_start: dates.recent, period_end: dates.recent, avg_sentiment: 0.6, sample_count: 4 },
      ]);
    }
    if (table === 'narrative_shifts') return Response.json([{ id: 'narrative', narrative_tag: 'Water', shift_type: 'rise', magnitude: 0.4, detected_at: dates.recent, source_count: 3 }]);
    if (table === 'articles' && init?.method !== 'HEAD') return Response.json([{ id: 'article', title: 'Water debate', source_name: 'Source', published_at: dates.recent, url: 'https://source.test/story', entity_mentions: [{ entity_id: ENTITY_ID, sentiment_score: 0.7 }] }]);
    if (table === 'articles' || table === 'rss_feeds') return new Response(null, { headers: { 'content-range': '0-0/7' } });
    return evidenceResponse(table, url);
  };
  const db = createClient('https://database.test', 'fixture', { global: { fetch: transport }, auth: { persistSession: false } });
  return { fixture, db, identities, calls, state, dates };
}
