import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { tenureHarness } from './fixtures/entity-tenure/cases';
import { appointmentNow, appointmentEntityId } from './fixtures/entity-appointment-proof/harness';
import { createConnectionRepository } from '@/lib/entities/connection-repository';
import { loadVerifiedEntityEvidence } from '@/lib/entities/evidence';
import { appendEntityEvidence } from '@/lib/entities/runtime';
import { loadEntityDetailEvidence, loadWatchlistEvidencePreviews } from '@/lib/entities/dashboard-evidence';
import EntityEvidencePanel from '@/app/dashboard/entities/entity-evidence-panel';
import { prepareAppointmentEvidence } from '@/lib/entities/appointment-evidence-package';
import { sha256 } from '@/lib/entities/discovery';

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(appointmentNow);
  vi.stubEnv('ENTITY_DISCOVERY_ENABLED', 'true'); vi.stubEnv('ENTITY_APPOINTMENTS_ENABLED', 'true'); vi.stubEnv('ENTITY_TENURE_EVIDENCE_ENABLED', 'true');
  vi.stubGlobal('fetch', () => { throw new Error('UNEXPECTED_EXTERNAL_REQUEST'); });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('historical observations joined through existing retained appointment proof', () => {
  it('joins the real scanner output through reader, dashboard, watchlist, UI and PULSE context', async () => {
    const h = tenureHarness(); const reader = createConnectionRepository(h.db);
    const page = await reader.lookupEntityEvidence(appointmentEntityId);
    expect(page.citations).toHaveLength(1);
    expect(page.citations[0]).toMatchObject({ contextText: h.passage, sourceUrl: h.sourceState.row.source_url,
      pageStart: 7, pageEnd: 8, tenurePeriod: { startDate: '2021-08-05', endDate: '2024-06-19', sourceText: h.proof.evidence[0].sourceText } });
    expect(page.appointments![0].tenurePeriods).toHaveLength(1);
    const query = h.reads.find(read => read.path.endsWith('/entity_discovery_observations'))!;
    expect(query.params.get('normalized_name')).toContain('the minister of finance enoch godongwana');
    const dashboard = await loadEntityDetailEvidence(reader, appointmentEntityId);
    const html = renderToStaticMarkup(<EntityEvidencePanel entityId={appointmentEntityId} initialEvidence={dashboard} />);
    expect(html).toContain(h.passage); expect(html).toContain('2021-08-05');
    expect((await loadWatchlistEvidencePreviews(reader, [appointmentEntityId])).get(appointmentEntityId)?.latest).toHaveLength(1);
    const bundle = await loadVerifiedEntityEvidence(h.repository, h.proof.identityKey, appointmentNow);
    expect(bundle?.profile.role).toBeNull(); expect(bundle?.passages[0].evidenceKind).toBe('bounded_tenure_mention');
    const context = appendEntityEvidence('retained evidence', 'historical question', [bundle!], 5000);
    expect(context).toContain(h.passage); expect(context).toContain('"physicalPageEnd":8');
    expect(context).toContain('"startDate":"2021-08-05"'); expect(context).toContain(h.proof.evidence[0].sourceUrl);
  });
  it.each(['content', 'source_url', 'published_at', 'deleted'])('withdraws a passage after current source %s changes', async field => {
    const h = tenureHarness(); const reader = createConnectionRepository(h.db);
    expect((await reader.lookupEntityEvidence(appointmentEntityId)).citations).toHaveLength(1);
    if (field === 'content') h.sourceState.row.content = 'Corrected source';
    if (field === 'source_url') h.sourceState.row.source_url = 'https://corrected.test/document';
    if (field === 'published_at') h.sourceState.row.published_at = '2024-09-01T00:00:00Z';
    if (field === 'deleted') h.sourceState.deleted = true;
    expect((await reader.lookupEntityEvidence(appointmentEntityId)).citations).toEqual([]);
  });
  it.each(['2021-08-05T10:00:00Z', '2024-06-19T10:00:00Z', '2024-06-25T10:00:00Z', '2024-09-01T10:00:00Z'])('withholds boundary, gap or unbounded publication %s', async date => {
    const h = tenureHarness(); h.sourceState.row.published_at = date; h.restage();
    expect((await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId)).citations).toEqual([]);
  });
  it('withholds an actual existing corpus chunk with no publication date', async () => {
    const h = tenureHarness(); h.useUndatedLiveChunk();
    expect(h.sourceState.row.published_at).toBeNull();
    expect((await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId)).citations).toEqual([]);
  });
  it('withdraws historical attribution when the register is revoked', async () => {
    const h = tenureHarness(); h.state.revoked = true;
    expect((await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId)).citations).toEqual([]);
    expect(h.reads.some(read => read.path.endsWith('/entity_discovery_observations'))).toBe(false);
  });
  it('withholds conflicting historical periods and their raw claims while retaining the agreed appointment sentence', async () => {
    const h = tenureHarness(); const sources = structuredClone(h.proof.sources);
    sources.biography.raw = sources.biography.raw.replaceAll('5 August 2021', '5 August 2020');
    sources.biography.sourceSha256 = sha256(sources.biography.raw);
    const conflict = prepareAppointmentEvidence(sources, appointmentNow);
    h.state.rows.push({ ...h.state.rows[0], id: conflict.packageSha256, body: conflict });
    const page = await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId);
    expect(page.citations).toEqual([]);
    expect(page.appointments![0].tenurePeriods).toBeUndefined();
    expect(page.appointments![0].sourceText).toBe('Mr Enoch Godongwana was appointed as Minister of Finance from 3 July 2024.');
    expect(page.appointments![0].sourceText).not.toContain('also held');
  });
  it('resolves a complete source name with an honorific without accepting shortened aliases', async () => {
    const h = tenureHarness(); h.sourceState.row.content = 'Mr Enoch Godongwana, Minister of Finance, presented the synthetic historical statement.'; h.restage();
    const page = await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId);
    expect(page.citations).toHaveLength(1); expect(page.citations[0].mentionSpan.text).toBe('Enoch Godongwana');
  });
  it('makes no historical observation reads with the new feature disabled', async () => {
    const h = tenureHarness(); vi.stubEnv('ENTITY_TENURE_EVIDENCE_ENABLED', 'false');
    const page = await createConnectionRepository(h.db).lookupEntityEvidence(appointmentEntityId);
    expect(page.citations).toEqual([]); expect(page.appointments![0].tenurePeriods).toBeUndefined();
    expect(h.reads.some(read => read.path.endsWith('/entity_discovery_observations'))).toBe(false);
  });
});
