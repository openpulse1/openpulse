import { z } from 'zod';

// Golden identity cases list each candidate as its own record, so two distinct people with exactly
// the same full name stay distinct: the option and the permanent entity ID identify a candidate,
// never the name.
export const ABSTENTIONS = ['neither', 'insufficient_evidence'] as const;

export const identityCandidateSchema = z.object({
  option: z.string().regex(/^c[1-8]$/u),
  entityId: z.string().trim().min(1),
  name: z.string().trim().min(1),
  // A source-backed fact that separates same-name candidates; null when the name alone is distinct.
  context: z.string().trim().min(1).nullable(),
}).strict();

export const identityCaseSchema = z.object({
  id: z.string().min(1),
  sourceIdentity: z.string().min(1),
  sourceRecordId: z.string().min(1),
  sourceSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  span: z.object({ start: z.number().int().nonnegative(), length: z.number().int().positive() }).strict(),
  surface: z.string().min(1),
  candidates: z.array(identityCandidateSchema).max(8),
  // The expected option ID, or an abstention.
  expected: z.string().min(1),
  reason: z.string().optional(),
  founder_check: z.string().optional(),
  research_check: z.string().optional(),
}).strict().superRefine((item, context) => {
  // Options are positional so they match the options the question builder assigns.
  if (item.candidates.some((candidate, index) => candidate.option !== `c${index + 1}`)) {
    context.addIssue({ code: 'custom', message: 'CANDIDATE_OPTION_ORDER' });
  }
  if (new Set(item.candidates.map(candidate => candidate.entityId)).size !== item.candidates.length) {
    context.addIssue({ code: 'custom', message: 'DUPLICATE_CANDIDATE_ENTITY' });
  }
  if (!(ABSTENTIONS as readonly string[]).includes(item.expected) && !item.candidates.some(candidate => candidate.option === item.expected)) {
    context.addIssue({ code: 'custom', message: 'EXPECTED_OPTION_UNKNOWN' });
  }
});

export type IdentityCandidate = z.infer<typeof identityCandidateSchema>;
export type IdentityCase = z.infer<typeof identityCaseSchema>;

/** Name-keyed cases cannot represent same-name candidates, so they are refused rather than guessed. */
export function parseIdentityCases(value: unknown): IdentityCase[] {
  const cases = z.object({ cases: z.array(z.unknown()) }).passthrough().parse(value).cases;
  if (cases.some(item => item !== null && typeof item === 'object'
    && ('candidateEntityIds' in item || (Array.isArray((item as { candidates?: unknown }).candidates)
      && (item as { candidates: unknown[] }).candidates.some(candidate => typeof candidate === 'string'))))) {
    throw new Error('IDENTITY_CASES_LEGACY_SHAPE');
  }
  return cases.map(item => identityCaseSchema.parse(item));
}

/** The expected permanent entity ID, or the abstention itself. */
export function expectedIdentity(item: IdentityCase): string {
  return item.candidates.find(candidate => candidate.option === item.expected)?.entityId ?? item.expected;
}

const words = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Exactly one candidate's full name appears in the surface. Same-name candidates both appear,
 *  so they never produce a deterministic match. */
export function deterministicIdentity(item: Pick<IdentityCase, 'surface' | 'candidates'>): string | null {
  const surface = ` ${words(item.surface)} `;
  const named = item.candidates.filter(candidate => surface.includes(` ${words(candidate.name)} `));
  return named.length === 1 ? named[0].entityId : null;
}

/** Candidates in option order for the question builder. */
export function questionCandidates(item: IdentityCase, rolesOf: (entityId: string) => string[]) {
  return item.candidates.map(candidate => ({ option: candidate.option, entityId: candidate.entityId, name: candidate.name,
    roles: rolesOf(candidate.entityId), ...(candidate.context === null ? {} : { context: candidate.context }) }));
}

type LegacyIdentityCase = Omit<IdentityCase, 'candidates'> & { candidates: string[]; candidateEntityIds: Record<string, string> };

/** Mechanical conversion of a name-keyed case: order, names and IDs are kept and no context is added. */
export function migrateLegacyIdentityCase(legacy: LegacyIdentityCase): IdentityCase {
  const { candidateEntityIds, ...rest } = legacy;
  if (new Set(legacy.candidates).size !== legacy.candidates.length) throw new Error(`LEGACY_DUPLICATE_NAME:${legacy.id}`);
  const candidates = legacy.candidates.map((name, index) => {
    if (!Object.hasOwn(candidateEntityIds, name)) throw new Error(`LEGACY_ENTITY_MISSING:${legacy.id}`);
    return { option: `c${index + 1}`, entityId: candidateEntityIds[name], name, context: null };
  });
  const option = candidates.find(candidate => candidate.name === legacy.expected)?.option;
  return identityCaseSchema.parse({ ...rest, candidates, expected: option ?? legacy.expected });
}
