import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { discoverNameSurfaces, observeCorpusSource, scanCorpusPage, CORPUS_PAGE_SIZE, CORPUS_OBSERVATION_BATCH_SIZE } from '@/lib/entities/corpus-discovery';
import { sha256 } from '@/lib/entities/discovery';

function database(rows: Record<string, unknown>[], stageError = false) {
  const rpc = vi.fn(async (name: string, args: Record<string, unknown>) => {
    if (name === 'advance_entity_discovery_scan') return { data: true, error: null };
    if (stageError) return { data: null, error: { message: 'unavailable' } };
    return { data: { inserted: (args.p_rows as unknown[]).length, unchanged: 0 }, error: null };
  });
  const gt = vi.fn(async () => ({ data: rows, error: null }));
  const query = { gt, then: (resolve: (value: unknown) => void) => Promise.resolve({ data: rows, error: null }).then(resolve) };
  const maybeSingle = async () => ({ data: { after_id: 'previous', revision: 4 }, error: null });
  const progressSelect = () => ({ eq: () => ({ maybeSingle }) });
  const limit = vi.fn(() => query);
  const recordSelect = () => ({ order: () => ({ limit }) });
  const db = { rpc, from: (table: string) => table === 'entity_discovery_scan_progress'
    ? { select: progressSelect } : { select: recordSelect } };
  return { db: db as unknown as SupabaseClient, rpc, gt, limit };
}

describe('corpus candidate discovery', () => {
  it('bounds source reads and observation transactions during a dense record',async()=>{
    const {db,rpc,limit}=database([{id:'dense-row',body:'John Smith met Jane Doe. '.repeat(180)}]);
    await scanCorpusPage(db,'pmg_content',Date.now()+10000);
    expect(limit).toHaveBeenCalledWith(CORPUS_PAGE_SIZE);expect(CORPUS_PAGE_SIZE).toBe(10);
    const batches=rpc.mock.calls.filter(([name])=>name==='stage_entity_discovery_observations').map(([,args])=>(args.p_rows as unknown[]).length);
    expect(batches.length).toBeGreaterThan(1);expect(Math.max(...batches)).toBe(CORPUS_OBSERVATION_BATCH_SIZE);expect(CORPUS_OBSERVATION_BATCH_SIZE).toBe(100);
    expect(rpc.mock.calls.at(-1)?.[0]).toBe('advance_entity_discovery_scan');
  });
  it('extracts Unicode surfaces without assigning identities', () => {
    expect(discoverNameSurfaces('Zoë Dlamini met Pieter van der Merwe.')).toEqual(['Zoë Dlamini', 'Pieter van der Merwe']);
  });
  it('keeps separate names and acronyms without asserting identity', () => {
    expect(discoverNameSurfaces('John Smith and Jane Doe spoke to ANC and DA members.'))
      .toEqual(['John Smith', 'Jane Doe', 'ANC', 'DA']);
  });
  it('captures boundary-spanning mentions once with exact Unicode positions', () => {
    const text = '😀'.repeat(1395) + ' Zoë Dlamini spoke. ' + 'b'.repeat(900) + ' Zoë Dlamini returned.';
    const observations = [...observeCorpusSource({ text, sourceIdentity: 'documents', sourceRecordId: 'record',
      sourceSha256: sha256(text), sourceUrl: null, sourceClass: 'document', publishedAt: null, pageStart: 2, pageEnd: 3 })];
    expect(observations).toHaveLength(2);
    expect(observations.map(row => row.name)).toEqual(['Zoë Dlamini', 'Zoë Dlamini']);
    for (const row of observations) {
      expect(Array.from(row.text).length).toBeLessThanOrEqual(1800);
      expect(row.sourceSha256).toBe(sha256(text));
      expect(Array.from(row.text).slice(row.start, row.end).join('')).toBe(row.name);
      const offset = Number(row.sourceRecordId.split(':').at(-1));
      expect(Array.from(text).slice(offset + row.start, offset + row.end).join('')).toBe(row.name);
      expect(row.clientVisible).toBe(false);
    }
    expect(new Set(observations.map(row => row.id)).size).toBe(2);
  });
  it('stages parliamentary evidence before advancing its checkpoint', async () => {
    const { db, rpc, gt } = database([{ id: 'row-1', body: 'Zoë Dlamini spoke.', source_url: 'https://pmg.org.za/report', published_at: null }]);
    expect(await scanCorpusPage(db, 'pmg_content', Date.now() + 10000)).toMatchObject({ records: 1, observations: 1, sweepComplete: false });
    expect(gt).toHaveBeenCalledWith('id', 'previous');
    expect(rpc.mock.calls[0][1].p_rows).toEqual([expect.objectContaining({ sourceClass: 'parliament', clientVisible: false })]);
    expect(rpc.mock.calls.at(-1)).toEqual(['advance_entity_discovery_scan', { p_source: 'pmg_content', p_revision: 4, p_after_id: 'row-1' }]);
  });
  it('retains checkpoint on storage failure', async () => {
    const { db, rpc } = database([{ id: 'row-1', content: 'Zoë Dlamini spoke.' }], true);
    await expect(scanCorpusPage(db, 'knowledge_chunks', Date.now() + 10000)).rejects.toThrow('DISCOVERY_STAGING_FAILED');
    expect(rpc.mock.calls.some(([name]) => name === 'advance_entity_discovery_scan')).toBe(false);
  });
  it('does not advance until accepted connection writes succeed',async()=>{
    const {db,rpc}=database([{id:'row-1',body:'Zoë Dlamini spoke.'}]);
    const connect=vi.fn().mockRejectedValue(new Error('EVIDENCE_STORAGE_FAILED'));
    await expect(scanCorpusPage(db,'pmg_content',Date.now()+10000,{connect,inventory:[],
      personReadiness:{state:'absent',revision:null,reason:null}})).rejects.toThrow('EVIDENCE_STORAGE_FAILED');
    expect(rpc.mock.calls.some(([name])=>name==='advance_entity_discovery_scan')).toBe(false);
  });
  it('starts another sweep only after an empty page', async () => {
    const { db, rpc } = database([]);
    expect(await scanCorpusPage(db, 'articles', Date.now() + 10000)).toMatchObject({ sweepComplete: true });
    expect(rpc).toHaveBeenCalledWith('advance_entity_discovery_scan', { p_source: 'articles', p_revision: 4, p_after_id: null });
  });
  it('does not label social articles as news', async () => {
    const { db, rpc } = database([{ id: 'row-1', platform: 'twitter', content: 'Zoë Dlamini spoke.' }]);
    await scanCorpusPage(db, 'articles', Date.now() + 10000);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('stops at its deadline without advancing', async () => {
    const { db, rpc } = database([{ id: 'row-1', body: 'Zoë Dlamini spoke.' }]);
    await expect(scanCorpusPage(db, 'pmg_content', 0)).rejects.toThrow('DISCOVERY_SCAN_DEADLINE');
    expect(rpc).not.toHaveBeenCalled();
  });
});
