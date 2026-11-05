import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDecisionClient, type DecisionQuestion } from '@/lib/entities/decision-client';
import { identityMatchQuestion, sameMatterQuestion, relationshipStatedQuestion, type RelationshipType } from '@/lib/entities/decision-questions';
import type { MatterRecord } from '@/lib/entities/matters';

const mention = { surface: 'Nomsa Example', passage: 'Councillor Nomsa Example spoke in City A.', sourceDate: '2026-11-04', publisher: 'Official minutes' };
const candidate = { entityId: 'person-a', name: 'Nomsa Example', roles: ['councillor'], party: 'Party A', geography: 'City A' };
const matter = (id: string): MatterRecord & { summary: string } => ({
  id, anchors: [{ issuingAuthority: id, jurisdiction: 'national', recordType: 'tender', normalizedReference: 'RFQ-12-2025' }],
  explicitReferences: [], participantIds: ['person-a'], departments: [], topics: ['procurement'], summary: 'A source-stated matter.',
});
const wireSize = (built: { state: string; question: DecisionQuestion }) => Buffer.byteLength(JSON.stringify({
  model: 'd'.repeat(64), state: built.state, questions: { decision: { type: 'choice', ...built.question } },
}), 'utf8');

afterEach(() => vi.restoreAllMocks());

describe('identityMatchQuestion', () => {
  it('maps candidates in order and keeps abstentions separate from permanent IDs', () => {
    const second = { entityId: 'person-b', name: 'N. Example', roles: ['journalist'] };
    const built = identityMatchQuestion(mention, [candidate, second]);
    expect(Object.keys(built.question.criteria)).toEqual(['c1', 'c2', 'neither', 'insufficient_evidence']);
    expect(built.optionToEntity).toEqual({ c1: 'person-a', c2: 'person-b', neither: null, insufficient_evidence: null });
    const state = JSON.parse(built.state);
    expect(state.mention).toEqual(mention);
    expect(state.candidates).toEqual([{ option: 'c1', ...candidate }, { option: 'c2', ...second }]);
    expect(built.question.instructions).toMatch(/untrusted/i);
    expect(built.question.instructions).toMatch(/propos/i);
  });

  it('allows eight candidates and ten choices, and throws TOO_MANY_CANDIDATES for nine', () => {
    const candidates = Array.from({ length: 8 }, (_, i) => ({ ...candidate, entityId: `person-${i}` }));
    const built = identityMatchQuestion(mention, candidates);
    expect(Object.keys(built.question.criteria)).toHaveLength(10);
    expect(built.optionToEntity.c8).toBe('person-7');
    expect(() => identityMatchQuestion(mention, [...candidates, { ...candidate, entityId: 'person-8' }])).toThrow('TOO_MANY_CANDIDATES');
  });

  it('keeps the two abstention choices when no candidate was supplied', () => {
    const built = identityMatchQuestion(mention, []);
    expect(built.optionToEntity).toEqual({ neither: null, insufficient_evidence: null });
    expect(Object.keys(built.question.criteria)).toHaveLength(2);
  });

  it.each([0, 6000, 12000])('cuts a long passage around a mention at position %s before checking size', (position) => {
    const input = { ...mention, passage: 'x'.repeat(position) + mention.surface + 'y'.repeat(12000 - position) };
    const original = structuredClone(input);
    const built = identityMatchQuestion(input, [candidate]);
    const state = JSON.parse(built.state);
    expect(state.mention.passage.length).toBeLessThanOrEqual(1500);
    expect(state.mention.passage).toContain(mention.surface);
    expect(state.passageWindow.end - state.passageWindow.start).toBe(state.mention.passage.length);
    expect(state.passageWindow.sourceLength).toBe(input.passage.length);
    expect(state.mention.passage).toBe(input.passage.slice(state.passageWindow.start, state.passageWindow.end));
    expect(input).toEqual(original);
    expect(Buffer.byteLength(built.state, 'utf8')).toBeLessThanOrEqual(12000);
    expect(wireSize(built)).toBeLessThanOrEqual(12000);
  });

  it('finds a literal case-insensitive surface without treating its punctuation as a pattern', () => {
    const built = identityMatchQuestion({ ...mention, surface: 'N. (Example)', passage: 'x'.repeat(5000) + 'N. (EXAMPLE)' }, [candidate]);
    expect(JSON.parse(built.state).mention.passage).toContain('N. (EXAMPLE)');
  });

  it('throws DECISION_INPUT_TOO_LARGE for metadata remaining over 12000 bytes after passage clipping', () => {
    expect(() => identityMatchQuestion(mention, [{ ...candidate, roles: ['x'.repeat(12001)] }])).toThrow('DECISION_INPUT_TOO_LARGE');
    expect(() => identityMatchQuestion(mention, [{ ...candidate, geography: 'Ж'.repeat(6500) }])).toThrow('DECISION_INPUT_TOO_LARGE');
    expect(() => identityMatchQuestion(mention, [{ ...candidate, roles: ['"'.repeat(5000)] }])).toThrow('DECISION_INPUT_TOO_LARGE');
  });

  it('accepts the exact serialized wire budget and rejects the next byte', () => {
    let low = 0;
    let high = 13000;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      try { identityMatchQuestion(mention, [{ ...candidate, roles: ['x'.repeat(mid)] }]); low = mid; }
      catch (error) { expect((error as Error).message).toBe('DECISION_INPUT_TOO_LARGE'); high = mid - 1; }
    }
    const built = identityMatchQuestion(mention, [{ ...candidate, roles: ['x'.repeat(low)] }]);
    expect(wireSize(built)).toBe(12000);
    expect(() => identityMatchQuestion(mention, [{ ...candidate, roles: ['x'.repeat(low + 1)] }])).toThrow('DECISION_INPUT_TOO_LARGE');
  });

  it('preserves caller metadata and isolates the serialized question from later edits', () => {
    const candidates = [structuredClone(candidate)];
    const built = identityMatchQuestion(mention, candidates);
    candidates[0].roles.push('later role');
    expect(JSON.parse(built.state).candidates[0].roles).toEqual(['councillor']);
    expect(candidate.roles).toEqual(['councillor']);
  });
});

describe('sameMatterQuestion', () => {
  it('keeps authority-scoped anchors, overlap facts and explicit source passages separate', () => {
    const a = matter('authority-a');
    const b = matter('authority-b');
    b.explicitReferences.push({ matterId: a.id, sourceRecordId: 'record-1', passage: 'The question names this tender.' });
    const built = sameMatterQuestion(a, b);
    expect(Object.keys(built.question.criteria)).toEqual(['explicitly_same', 'subject_overlap_only', 'unrelated', 'insufficient_evidence']);
    expect(JSON.parse(built.state)).toMatchObject({ a, b });
    expect(built.question.criteria.explicitly_same).toMatch(/issuing authority/i);
    expect(built.question.criteria.explicitly_same).toMatch(/jurisdiction/i);
    expect(built.question.criteria.explicitly_same).toMatch(/record type/i);
    expect(built.question.instructions).toMatch(/untrusted/i);
    expect(built.question.instructions).toMatch(/allegation/i);
    expect(wireSize(built)).toBeLessThanOrEqual(12000);
  });

  it('rejects oversized matter evidence without silently dropping anchors or qualifiers', () => {
    expect(() => sameMatterQuestion({ ...matter('a'), summary: 'x'.repeat(12001) }, matter('b'))).toThrow('DECISION_INPUT_TOO_LARGE');
  });
});

describe('relationshipStatedQuestion', () => {
  const predicates: RelationshipType[] = ['member_of', 'leader_of', 'holds_office_in', 'employed_by', 'appointed_to', 'candidate_for', 'testified_at', 'implicated_in', 'investigated_by', 'refers_to', 'party_to', 'located_in'];
  it.each(predicates)('supports the fixed source-stated predicate %s', (predicate) => {
    const built = relationshipStatedQuestion('A quoted source passage.', 'Person A', predicate, 'Organisation B');
    expect(Object.keys(built.question.criteria)).toEqual(['stated', 'not_stated', 'contradicted']);
    expect(JSON.parse(built.state)).toMatchObject({ passage: 'A quoted source passage.', subject: 'Person A', predicate, object: 'Organisation B' });
    expect(built.question.instructions).toMatch(/untrusted/i);
    expect(built.question.instructions).toMatch(/co-occurrence/i);
    expect(built.question.instructions).toMatch(/legal status/i);
    expect(wireSize(built)).toBeLessThanOrEqual(12000);
  });

  it('rejects an interpretive verb outside the vocabulary and an oversized passage', () => {
    expect(() => relationshipStatedQuestion('Text', 'A', 'advanced' as RelationshipType, 'B')).toThrow('INVALID_RELATIONSHIP_TYPE');
    expect(() => relationshipStatedQuestion('x'.repeat(12001), 'A', 'member_of', 'B')).toThrow('DECISION_INPUT_TOO_LARGE');
  });
});

describe('compatibility with the unchanged decision client', () => {
  it('accepts all three builders using only an injected mock transport', async () => {
    const built = [identityMatchQuestion(mention, [candidate]), sameMatterQuestion(matter('a'), matter('b')),
      relationshipStatedQuestion('A belongs to B.', 'A', 'member_of', 'B')];
    for (const input of built) {
      const keys = Object.keys(input.question.criteria);
      const choice = keys[keys.length - 1];
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(Response.json({
        answers: { decision: { type: 'choice', choice, probabilities: Object.fromEntries(keys.map(key => [key, key === choice ? 1 : 0])) } },
        usage: { input_tokens: 20, output_tokens: 1 },
      }));
      const client = createDecisionClient({ endpoint: 'https://example.services.ai.azure.com/providers/microsoft/v1/systemone', deployment: 'd'.repeat(64), apiKey: 'offline-test-key' }, fetcher);
      expect((await client.assess(input.state, input.question)).choice).toBe(choice);
      expect(fetcher).toHaveBeenCalledOnce();
      expect(Buffer.byteLength(String(fetcher.mock.calls[0][1]?.body), 'utf8')).toBeLessThanOrEqual(12000);
    }
  });
});
