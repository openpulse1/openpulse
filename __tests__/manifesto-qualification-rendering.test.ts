import { createHash } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import fixtures from './fixtures/manifesto-qualification-rendering.json';
import qualifiedParaphrase from './fixtures/manifesto-qualified-paraphrase.json';
import programmeConditions from './fixtures/manifesto-programme-conditions.json';
import qualificationContext from './fixtures/manifesto-qualification-context.json';
import { makeSupabase } from './agent-eval/harness';
import { preserveManifestoQualifications } from '@/lib/ai/manifesto-qualification';
import { captureAgentRequest } from '@/lib/ai/agent-capture';
import type { DocumentDelivery } from '@/lib/ai/contract-payment-quote';

const h = vi.hoisted(() => ({ context: {} as Record<string, unknown>, answer: '', append: vi.fn(), release: vi.fn(), generate: vi.fn() }));
vi.mock('@/lib/auth/get-client', () => ({ getCurrentClientOrThrow: async () => ({ id: 'fixture-tenant', userId: 'fixture-user', plan: 'tier2' }), handleAuthError: () => new Response('denied', { status: 401 }) }));
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => makeSupabase({ articles: [], clientId: 'fixture-tenant' }).client }));
vi.mock('@/lib/redis/paid-usage-guard', () => ({ acquirePaidUsage: async () => ({ ok: true, token: 'fixture-lease' }), releasePaidUsage: (...args: unknown[]) => h.release(...args) }));
vi.mock('@/lib/ai/agent-context', async original => ({ ...await original<typeof import('@/lib/ai/agent-context')>(),
  buildAgentContext: async () => h.context, loadClientMemory: async () => '',
  loadAgentSession: async () => ({ messages: [], unavailable: false }),
  appendAgentSession: (...args: unknown[]) => h.append(...args), updateClientPreferences: async () => {},
}));
vi.mock('@/lib/ai/pulse-provider', () => ({ generatePulseAnswer: (...args: unknown[]) => h.generate(...args) }));
vi.mock('@/lib/ai/agent-data-lifecycle', () => ({ persistGroundedMemories: async () => {} }));
import { POST } from '@/app/api/agent/chat/route';

beforeEach(() => {
  vi.clearAllMocks();
  h.append.mockResolvedValue({ ok: true });
  h.generate.mockImplementation(async () => ({ text: h.answer, model: 'fixture-provider', tokensUsed: 4 }));
});

it.each(fixtures)('restores actual omitted conditions using exact delivered bytes: $case', fixture => {
  const result = preserveManifestoQualifications(fixture.answer, fixture.delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  for (const repair of result.repairs) {
    const chunk = fixture.delivery.chunks.find(c => c.chunk_id === repair.chunk_id)!;
    expect(repair.delivered_sha256).toBe(createHash('sha256').update(chunk.text).digest('hex'));
    expect(result.answer).toContain(repair.rendered);
    for (const segment of repair.segments) expect(chunk.text.slice(segment.start, segment.end)).toBe(segment.text);
  }
  let required = 'in line with applicable legislation';
  if (fixture.case === 'BROAD2026-0') required = 'where applicable';
  if (fixture.case === 'FOUNDER_BROWSER-4') required = 'Where municipalities lack the resources';
  if (fixture.case === 'A6-0') required = 'governed well and use money properly';
  expect(result.answer).toContain(required);
  if (fixture.case === 'BROAD2026-0') {
    for (const party of ['ANC', 'BOSA']) {
      const original = fixture.answer.split('\n').find(line => line.startsWith(`- ${party} (`))!;
      expect(result.answer).toContain(original);
    }
  }
  if (fixture.case === 'A15-0') expect(result.answer).toContain('title deeds to qualifying residents');
  if (fixture.case === 'A6-0') expect(result.answer).toContain('sound governance, proper revenue management, and clear reinvestment into infrastructure');
  expect(preserveManifestoQualifications(result.answer, fixture.delivery).repairs).toEqual([]);
});

it('keeps an explicitly linked condition with its antecedent, without crossing source boundaries', () => {
  const antecedent = 'The DA will advocate similar incentive-based grants from Treasury.';
  const condition = 'This ensures that where municipalities are governed well and use money properly, more money is released to improve electricity services.';
  const chunk = { document_name: 'DA 2026 Local Government Elections Manifesto', chunk_id: 'fixture-chunk', text: `${antecedent} ${condition}` };
  const delivery: DocumentDelivery = { chunks: [chunk], maxWords: 300, hasPmg: false };
  const result = preserveManifestoQualifications(antecedent, delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain(`“${antecedent} ${condition}”`);
  for (const separator of ['\n', ' • ', ' […] ', ' An unrelated commitment. ']) {
    expect(preserveManifestoQualifications(antecedent, { ...delivery, chunks: [{ ...chunk, text: `${antecedent}${separator}${condition}` }] }).repairs).toEqual([]);
  }
  expect(preserveManifestoQualifications(antecedent, { ...delivery, chunks: [{ ...chunk, text: antecedent }, { ...chunk, chunk_id: 'other-chunk', text: condition }] }).repairs).toEqual([]);
});

it('retains an observed qualified comparison across election cycles without a false alarm', () => {
  const result = preserveManifestoQualifications(qualifiedParaphrase.answer, qualifiedParaphrase.delivery);
  expect(result).toEqual({ answer: qualifiedParaphrase.answer, repairs: [], unresolved: false });
  const missingCondition = qualifiedParaphrase.answer.replace('where municipalities struggle, ', '');
  expect(preserveManifestoQualifications(missingCondition, qualifiedParaphrase.delivery).unresolved).toBe(true);
});

it('recognizes the coalition condition and refuses malformed extracted clauses', () => {
  const answer = 'Where voters choose coalitions, we will put a programme of government before political positions.';
  const chunk = { document_name: 'ActionSA 2026 Local Government Elections Manifesto', chunk_id: 'fixture-chunk',
    text: 'Where voters choose coalition government, we will put a programme of government before political positions.' };
  const delivery: DocumentDelivery = { chunks: [chunk], maxWords: 300, hasPmg: false };
  expect(preserveManifestoQualifications(answer, delivery).repairs).toEqual([]);
  expect(preserveManifestoQualifications(answer.replace('Where voters choose coalitions, ', ''), delivery).answer).toContain(chunk.text);
  expect(preserveManifestoQualifications(answer.replace('Where voters choose coalitions, ', ''), {
    ...delivery, chunks: [{ ...chunk, text: `Governing together when voters decide It ${chunk.text}` }],
  }).repairs).toEqual([]);
});

it.each(programmeConditions)('retains an observed correctly qualified answer and programme identity: $case', fixture => {
  expect(preserveManifestoQualifications(fixture.answer, fixture.delivery)).toEqual({ answer: fixture.answer, repairs: [], unresolved: false });
});

it('keeps the programme antecedent when restoring a missing funding condition', () => {
  const fixture = programmeConditions.find(f => f.case === 'DA_TREASURY_CONDITIONS-0')!;
  const answer = 'MTSP funding is released when municipalities demonstrate sound governance and proper revenue management.';
  const result = preserveManifestoQualifications(answer, fixture.delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain('World Bank Metro Trading Services Program (MTSP)');
  expect(result.answer).toContain('clear reinvestment into infrastructure');
  const repair = result.repairs[0];
  const chunk = fixture.delivery.chunks.find(c => c.chunk_id === repair.chunk_id)!;
  expect(repair.segments).toHaveLength(1);
  expect(chunk.text.slice(repair.clause_start, repair.clause_end)).toBe(repair.segments[0].text);
  expect(preserveManifestoQualifications(result.answer, fixture.delivery).repairs).toEqual([]);
});

it('does not let a programme scope summary excuse an unconditional funding claim', () => {
  const fixture = programmeConditions.find(f => f.case === 'DA_MTSP_CONDITIONS-v38')!;
  const answer = 'All municipalities will receive World Bank MTSP support for water, sanitation, electricity and waste services.';
  const result = preserveManifestoQualifications(answer, fixture.delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain('funding is released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure');
  expect(result.answer).not.toContain('All municipalities will receive');
});

it.each([
  ', but all councils get support automatically.',
  ', which guarantees support to every council.',
])('does not let an added entitlement hide behind a programme coverage summary: %s', tail => {
  const fixture = programmeConditions.find(f => f.case === 'DA_MTSP_CONDITIONS-v38')!;
  const answer = `These conditions apply to the MTSP programme covering water, sanitation, electricity and waste${tail}`;
  const result = preserveManifestoQualifications(answer, fixture.delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain('only when municipalities demonstrate sound governance');
  expect(result.answer).not.toContain(tail);
});

it.each([
  'Treasury grants are released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure. MTSP is a separate programme.',
  'MTSP funding is not released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure.',
])('restores the sourced programme condition instead of retaining an explicit contradiction: %s', answer => {
  const fixture = programmeConditions.find(f => f.case === 'DA_TREASURY_CONDITIONS-v38')!;
  const result = preserveManifestoQualifications(answer, fixture.delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain('World Bank Metro Trading Services Program (MTSP)');
  expect(result.answer).toContain('funding is released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure');
  expect(result.answer).not.toContain(answer.split('.')[0]);
});

it('retains positive support after a negative attribution contrast', () => {
  const fixture = programmeConditions.find(f => f.case === 'DA_TREASURY_CONDITIONS-v38')!;
  const answer = 'Support goes not to Treasury grants but to all municipalities receiving World Bank MTSP support for water, sanitation, electricity and waste services.';
  const result = preserveManifestoQualifications(answer, fixture.delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain('only when municipalities demonstrate sound governance');
});

it.each([
  'The manifesto does not say Treasury grants are released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure. Those conditions belong to the World Bank Metro Trading Services Program (MTSP), not to Treasury grants.',
  'The claim “Treasury grants are released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure” is incorrect. Those conditions belong to MTSP.',
])('keeps a supported correction distinct from the claim it rejects: %s', answer => {
  const fixture = programmeConditions.find(f => f.case === 'DA_TREASURY_CONDITIONS-v38')!;
  expect(preserveManifestoQualifications(answer, fixture.delivery)).toEqual({ answer, repairs: [], unresolved: false });
});

it('never attaches another party or election cycle to a comparison point', () => {
  const source = fixtures[0].delivery.chunks.find(c => c.document_name.startsWith('ACDP') && c.text.includes('where applicable'))!;
  const delivery: DocumentDelivery = { chunks: [source, { ...source, document_name: 'DA 2026 Local Government Elections Manifesto', text: 'The DA will appoint competent officials on merit.' }], maxWords: 650, hasPmg: false };
  const answer = '- DA: criminal liability under the National Water Act for sewage pollution.';
  expect(preserveManifestoQualifications(answer, delivery).answer).toBe(answer);
  const cycles = { ...delivery, chunks: [source, { ...source, document_name: source.document_name.replace('2026', '2024') }] };
  expect(preserveManifestoQualifications('- ACDP: criminal liability under the National Water Act for sewage pollution.', cycles).repairs).toEqual([]);
});

it('does not invent conditions from absent, incomplete or unrelated passages', () => {
  const source = fixtures[0].delivery.chunks.find(c => c.document_name.startsWith('ACDP') && c.text.includes('where applicable'))!;
  const answer = '- ACDP: criminal liability under the National Water Act for sewage pollution.';
  for (const text of [source.text.replace('where applicable, ', ''), 'Ensure that municipal officials are, where applicable, held criminally liable in terms of the National Water Act for sewage pollution…', 'Where applicable, the party will improve schools.']) {
    expect(preserveManifestoQualifications(answer, { chunks: [{ ...source, text }], maxWords: 650, hasPmg: false }).repairs).toEqual([]);
  }
  expect(preserveManifestoQualifications(answer, null).answer).toBe(answer);
});

it('refuses a repaired answer that cannot retain its conditions within the response bound', () => {
  expect(preserveManifestoQualifications(fixtures[0].answer, { ...fixtures[0].delivery, maxWords: 1 }).unresolved).toBe(true);
});

it('renders and persists the sourced condition through the actual route with a mocked provider', async () => {
  const fixture = fixtures[0]; h.answer = fixture.answer;
  h.context = {
    client: { id: 'fixture-tenant', name: 'Fixture', plan: 'tier2' }, client_memory: [], watchlist: [], recent_alerts: [], top_articles: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 }, context_window_date: '2026-10-04',
    user_query: 'compare 2026 manifestos', is_document_grounded_query: true, has_knowledge_base_evidence: true,
    manifesto_source_titles: [...new Set(fixture.delivery.chunks.map(c => c.document_name))],
    knowledge_chunks: fixture.delivery.chunks.map(c => ({ document_name: c.document_name, chunk_text: c.text, chunk_id: c.chunk_id, chunk_index: c.chunk_index, source_type: 'manifesto' })),
  };
  const capture = await captureAgentRequest(async () => {
    const response = await POST(new NextRequest('https://fixture.invalid/api/agent/chat', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'compare 2026 manifestos', session_id: 'fixture-session' }) }));
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    return { status: response.status, answer: events.filter(e => e.type === 'text').map(e => e.text).join(''), events };
  });
  expect(capture.result.status).toBe(200);
  expect(capture.result.answer).toContain('where applicable');
  expect(capture.events.some(e => e.stage === 'manifesto-qualification-rendering')).toBe(true);
  expect(h.generate).toHaveBeenCalledTimes(1);
  const stored = h.append.mock.calls[0][2] as Array<{ content: string }>;
  expect(stored[1].content).toBe(capture.result.answer.slice(0, 2000));
  expect(h.release).toHaveBeenCalledTimes(1);
  expect(capture.result.events.filter(e => e.type === 'done')).toHaveLength(1);
});


it.each(qualificationContext)('keeps the actual complete source-qualified answer without a refusal or duplicate quote: $case', fixture => {
  expect(preserveManifestoQualifications(fixture.answer, fixture.delivery)).toEqual({ answer: fixture.answer, repairs: [], unresolved: false });
});


it('keeps the stronger attributed source condition and its service, without qualifying a later release claim', () => {
  const fixture = qualificationContext[0];
  const water = 'The condition attached to Treasury incentive-based grants for water is that municipalities are governed well.';
  expect(preserveManifestoQualifications(water, fixture.delivery)).toEqual({ answer: water, repairs: [], unresolved: false });
  const electricity = water.replace('for water', 'for electricity');
  const result = preserveManifestoQualifications(electricity, fixture.delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
  if (!result.unresolved) {
    expect(result.answer).toContain('governed well and use money properly');
    expect(result.answer).not.toContain('improve water services');
  }
  const qualified = 'The condition attached to Treasury incentive-based grants for electricity is that municipalities are governed well and use money properly.';
  const unconditional = 'Treasury incentive-based grants associated with MIG will be released to improve electricity services for every municipality.';
  const later = preserveManifestoQualifications(`${qualified}\n\n${unconditional}`, fixture.delivery);
  expect(later.unresolved).toBe(false);
  expect(later.repairs).toHaveLength(1);
  expect(later.answer).toContain(qualified);
  expect(later.answer).not.toContain(unconditional);
});

it.each([
  'The condition attached to Treasury incentive-based grants for electricity is that municipalities are not governed well and use money properly.',
  'The condition attached to Treasury incentive-based grants for electricity is that municipalities are governed well and do not use money properly.',
  'The condition attached to Treasury incentive-based grants for electricity is that municipalities are governed well and use money properly, so all councils receive support automatically.',
])('does not recognize a reversed or extended attributed condition: %s', answer => {
  const result = preserveManifestoQualifications(answer, qualificationContext[0].delivery);
  expect(result.unresolved).toBe(false);
  expect(result.repairs).toHaveLength(1);
  expect(result.answer).toContain('where municipalities are governed well and use money properly');
  expect(result.answer).not.toContain(answer);
});

it('does not treat naming the MTSP conditions as complying with them', () => {
  const answer = 'MTSP funding is released to every municipality regardless of sound governance, proper revenue management, or clear reinvestment into infrastructure.';
  const result = preserveManifestoQualifications(answer, qualificationContext[1].delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
  if (!result.unresolved) {
    expect(result.answer).toContain('only when municipalities demonstrate sound governance');
    expect(result.answer).not.toContain('regardless');
  }
});

it.each(['incomplete quotation', 'intervening commentary', 'unconditional introduction', 'wrong programme'])('bounds the introduced source quotation: %s', variant => {
  const fixture = qualificationContext[1];
  const paragraphs = fixture.answer.split(/\n\s*\n/);
  if (variant === 'incomplete quotation') paragraphs[1] = paragraphs[1].replace('proper revenue management, and ', '');
  if (variant === 'intervening commentary') paragraphs.splice(1, 0, 'The next passage provides supporting detail.');
  if (variant === 'unconditional introduction') paragraphs[0] = 'All municipalities will receive World Bank MTSP support for water, sanitation, electricity and waste services. Its passage on municipal electricity says:';
  if (variant === 'wrong programme') paragraphs[0] = 'Treasury grants are released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure. MTSP is a separate programme. Its passage on municipal electricity says:';
  const result = preserveManifestoQualifications(paragraphs.join('\n\n'), fixture.delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
});

it.each(qualificationContext)('renders the captured supported answer through the actual route and persists it: $case', async fixture => {
  h.answer = fixture.answer;
  h.context = {
    client: { id: 'fixture-tenant', name: 'Fixture', plan: 'tier2' }, client_memory: [], watchlist: [], recent_alerts: [], top_articles: [],
    pipeline_stats: { total_articles: 0, articles_last_24h: 0, active_feeds: 0 }, context_window_date: '2026-10-05',
    user_query: 'What conditions does the DA 2026 manifesto give for electricity funding?', is_document_grounded_query: true, has_knowledge_base_evidence: true,
    manifesto_source_titles: ['DA 2026 Local Government Elections Manifesto'],
    knowledge_chunks: fixture.delivery.chunks.map(c => ({ document_name: c.document_name, chunk_text: c.text, chunk_id: c.chunk_id, chunk_index: c.chunk_index, source_type: 'manifesto' })),
  };
  const capture = await captureAgentRequest(async () => {
    const response = await POST(new NextRequest('https://fixture.invalid/api/agent/chat', { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'What conditions does the DA 2026 manifesto give for electricity funding?', session_id: 'fixture-session' }) }));
    const events = (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
    return { status: response.status, answer: events.filter(e => e.type === 'text').map(e => e.text).join(''), events };
  });
  expect(capture.result.status).toBe(200);
  expect(capture.result.answer).toBe(fixture.answer);
  expect(h.generate).toHaveBeenCalledTimes(1);
  const stored = h.append.mock.calls[0][2] as Array<{ content: string }>;
  expect(stored[1].content).toBe(capture.result.answer.slice(0, 2000));
  expect(h.release).toHaveBeenCalledTimes(1);
  expect(capture.result.events.filter(e => e.type === 'done')).toHaveLength(1);
});


it.each([
  'The condition attached to MTSP grants for electricity is that municipalities are governed well and use money properly.',
  'It is false that the condition attached to Treasury incentive-based grants for electricity is that municipalities are governed well and use money properly.',
  'The condition attached to EFF 2026 Treasury incentive-based grants for electricity is that municipalities are governed well and use money properly.',
  'The condition attached to DA 2024 Treasury incentive-based grants for electricity is that municipalities are governed well and use money properly.',
  'The condition attached to Treasury incentive-based grants for water is that municipalities are governed well and use money properly.',
  'Treasury incentive-based grants associated with MIG will be released to improve sanitation services for every municipality.',
])('does not lose the existing intervention on an unsupported attributed policy: %s', answer => {
  const result = preserveManifestoQualifications(answer, qualificationContext[0].delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
});

it.each([
  'The DA 2026 Local Government Elections Manifesto states that World Bank Metro Trading Services Program (MTSP) funding is performance-based and released only when every municipality asks for support.',
  'The DA 2026 Local Government Elections Manifesto states that World Bank Metro Trading Services Program (MTSP) funding is not released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure.',
  'The EFF 2026 Local Government Elections Manifesto states that World Bank Metro Trading Services Program (MTSP) funding is performance-based and released only against demonstrated governance and reinvestment.',
  'The DA 2024 Local Government Elections Manifesto states that World Bank Metro Trading Services Program (MTSP) funding is performance-based and released only against demonstrated governance and reinvestment.',
])('does not let a correct quotation excuse a false introduction: %s', intro => {
  const fixture = qualificationContext[1];
  const paragraphs = fixture.answer.split(/\n\s*\n/);
  paragraphs[0] = `${intro} Its passage on municipal electricity says:`;
  const result = preserveManifestoQualifications(paragraphs.join('\n\n'), fixture.delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
});

it('does not use an earlier qualified MTSP quote to excuse a later unconditional release in the same paragraph', () => {
  const fixture = qualificationContext[1];
  const quote = fixture.answer.split(/\n\s*\n/)[1];
  const unconditional = 'All municipalities will receive World Bank MTSP support for water, sanitation, electricity and waste services.';
  const result = preserveManifestoQualifications(`${quote} ${unconditional}`, fixture.delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
  if (!result.unresolved) expect(result.answer).not.toContain(unconditional);
});


it.each([
  'The DA 2026 Local Government Elections Manifesto says that World Bank Metro Trading Services Program (MTSP) funding is not released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure.',
  'According to the DA 2026 Local Government Elections Manifesto, World Bank Metro Trading Services Program (MTSP) funding is not released only when municipalities demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure.',
  'The DA 2026 Local Government Elections Manifesto states that World Bank Metro Trading Services Program (MTSP) funding does not require municipalities to demonstrate sound governance, proper revenue management, and clear reinvestment into infrastructure.',
])('retains the sourced release condition through direct source-attribution variants: %s', answer => {
  const result = preserveManifestoQualifications(answer, qualificationContext[1].delivery);
  expect(result.unresolved || result.repairs.length > 0).toBe(true);
});
