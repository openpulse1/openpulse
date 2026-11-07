import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { deterministicIdentity, expectedIdentity, identityCaseSchema, migrateLegacyIdentityCase, parseIdentityCases,
  questionCandidates, type IdentityCase } from '@/lib/entities/decision-golden';
import { identityMatchQuestion } from '@/lib/entities/decision-questions';
import { gateIdentityProposal, type Proposal } from '@/lib/entities/decision-gate';

const FIXTURE = '__tests__/fixtures/entity-golden/identity-cases.json';
// The commit that added the name-keyed golden set; the migration is checked against it.
const LEGACY_COMMIT = '14e0e2c';
type Legacy = Omit<IdentityCase, 'candidates'> & { candidates: string[]; candidateEntityIds: Record<string, string> };

const current = JSON.parse(readFileSync(join(__dirname, '..', FIXTURE), 'utf8')) as { version: string; createdAt: string; cases: unknown[] };
const legacyFile = JSON.parse(execFileSync('/usr/bin/git', ['show', `${LEGACY_COMMIT}:${FIXTURE}`],
  { cwd: join(__dirname, '..'), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })) as { createdAt: string; cases: Legacy[] };
const cases = parseIdentityCases(current);

// The runner's deterministic match before the change, kept here only to compare against.
const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function legacyDeterministic(item: Legacy): string | null {
  const surface = ` ${words(item.surface)} `;
  const named = item.candidates.filter(name => surface.includes(` ${words(name)} `));
  return named.length === 1 ? item.candidateEntityIds[named[0]] : null;
}
const roles = (entityId: string) => [`role-of-${entityId}`];

describe('golden identity fixture migration', () => {
  it('keeps exactly the same 61 cases in the same order', () => {
    expect(cases).toHaveLength(61);
    expect(cases.map(item => item.id)).toEqual(legacyFile.cases.map(item => item.id));
    expect(current.createdAt).toBe(legacyFile.createdAt);
  });

  it('maps every expected answer to the same entity ID, or the same abstention, as before', () => {
    for (const [index, legacy] of legacyFile.cases.entries()) {
      const before = legacy.candidateEntityIds[legacy.expected] ?? legacy.expected;
      expect(expectedIdentity(cases[index]), legacy.id).toBe(before);
    }
    expect(cases.filter(item => item.expected === 'neither')).toHaveLength(28);
  });

  it('keeps candidate order, names and IDs, adds no context and is the mechanical migration of the old case', () => {
    for (const [index, legacy] of legacyFile.cases.entries()) {
      const item = cases[index];
      expect(item.candidates.map(candidate => [candidate.name, candidate.entityId]), legacy.id)
        .toEqual(legacy.candidates.map(name => [name, legacy.candidateEntityIds[name]]));
      expect(item.candidates.every(candidate => candidate.context === null)).toBe(true);
      expect(migrateLegacyIdentityCase(legacy)).toEqual(item);
      const without = (record: object, keys: readonly string[]) =>
        Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
      expect(without(item, ['candidates', 'expected'])).toEqual(without(legacy, ['candidates', 'expected', 'candidateEntityIds']));
    }
  });

  it('gives the same deterministic match and the same Decision-1 question state as before', () => {
    for (const [index, legacy] of legacyFile.cases.entries()) {
      const item = cases[index];
      expect(deterministicIdentity(item), legacy.id).toBe(legacyDeterministic(legacy));
      const mention = { surface: legacy.surface, passage: `Report: ${legacy.surface} spoke.`, sourceDate: '2026-11-05', publisher: 'fixture' };
      const before = identityMatchQuestion(mention, legacy.candidates.map(name => ({ entityId: legacy.candidateEntityIds[name], name,
        roles: roles(legacy.candidateEntityIds[name]) })));
      const after = identityMatchQuestion(mention, questionCandidates(item, roles));
      expect(after.state, legacy.id).toBe(before.state);
      expect(after.question).toEqual(before.question);
      expect(after.optionToEntity).toEqual(before.optionToEntity);
    }
  });

  it('refuses the name-keyed shape instead of guessing', () => {
    expect(() => parseIdentityCases(legacyFile)).toThrow('IDENTITY_CASES_LEGACY_SHAPE');
  });
});

// Synthetic records for the shape and gate only; they are not golden cases.
const sameName = (): IdentityCase => ({ id: 'synthetic-same-name', sourceIdentity: 'articles',
  sourceRecordId: 'synthetic', sourceSha256: 'a'.repeat(64), span: { start: 0, length: 9 }, surface: 'Same Name',
  candidates: [
    { option: 'c1', entityId: 'entity-one', name: 'Same Name', context: 'synthetic context one' },
    { option: 'c2', entityId: 'entity-two', name: 'Same Name', context: 'synthetic context two' },
  ], expected: 'c2' });
const proposal = (choice: string): Proposal => ({ kind: 'identity', choice, probability: 0.99, margin: 0.95, latencyMs: 5 });

describe('same-name candidates', () => {
  it('represents two candidates with the same full name as distinct options and entity IDs', () => {
    const item = identityCaseSchema.parse(sameName());
    expect(expectedIdentity(item)).toBe('entity-two');
    const built = identityMatchQuestion({ surface: item.surface, passage: 'Same Name spoke.', sourceDate: '2026-11-05', publisher: 'fixture' },
      questionCandidates(item, () => []));
    expect(built.optionToEntity).toEqual({ c1: 'entity-one', c2: 'entity-two', neither: null, insufficient_evidence: null });
    expect(JSON.parse(built.state).candidates).toEqual([
      { option: 'c1', entityId: 'entity-one', name: 'Same Name', roles: [], context: 'synthetic context one' },
      { option: 'c2', entityId: 'entity-two', name: 'Same Name', roles: [], context: 'synthetic context two' },
    ]);
  });

  it('never finds a deterministic match when the surface names two same-name candidates', () => {
    expect(deterministicIdentity(sameName())).toBeNull();
  });

  it('never auto-links an option whose candidate shares the deterministic name but has a different entity ID', () => {
    const item = sameName();
    const built = identityMatchQuestion({ surface: item.surface, passage: 'Same Name spoke.', sourceDate: '2026-11-05', publisher: 'fixture' },
      questionCandidates(item, () => []));
    const ctx = { exactlyOneDeterministicMatch: true, confirmingFact: true, deterministicEntityId: 'entity-one',
      optionToEntity: built.optionToEntity, thresholds: { minProbability: 0.9, minMargin: 0.5 } };
    expect(gateIdentityProposal(proposal('c2'), ctx)).toEqual({ outcome: 'review', reason: 'CHOICE_CONFLICTS_DETERMINISTIC' });
    // The protection is the entity ID comparison: the matching option still links.
    expect(gateIdentityProposal(proposal('c1'), ctx).outcome).toBe('auto_link');
    // As the runner wires it, the ambiguous surface has no deterministic identity, so neither option links.
    const wired = { ...ctx, deterministicEntityId: deterministicIdentity(item), exactlyOneDeterministicMatch: deterministicIdentity(item) !== null };
    for (const choice of ['c1', 'c2']) expect(gateIdentityProposal(proposal(choice), wired).outcome).toBe('review');
  });

  it('rejects duplicate entity IDs, out-of-order options and an unknown expected option', () => {
    const item = sameName();
    expect(identityCaseSchema.safeParse({ ...item, candidates: [item.candidates[0], { ...item.candidates[1], entityId: 'entity-one' }] }).success).toBe(false);
    expect(identityCaseSchema.safeParse({ ...item, candidates: [{ ...item.candidates[0], option: 'c2' }, { ...item.candidates[1], option: 'c1' }] }).success).toBe(false);
    expect(identityCaseSchema.safeParse({ ...item, expected: 'c3' }).success).toBe(false);
    expect(identityCaseSchema.safeParse({ ...item, expected: 'insufficient_evidence' }).success).toBe(true);
  });

  it('refuses a supplied option that does not match its position in the question', () => {
    expect(() => identityMatchQuestion({ surface: 'Same Name', passage: 'Same Name spoke.', sourceDate: '2026-11-05', publisher: 'fixture' },
      [{ option: 'c2', entityId: 'entity-two', name: 'Same Name', roles: [] }])).toThrow('CANDIDATE_OPTION_MISMATCH');
  });
});
