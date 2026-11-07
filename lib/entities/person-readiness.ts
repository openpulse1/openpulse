import { z } from 'zod';
import { personPublicationRevisionSchema } from './person-identity';

const identityKey = z.string().regex(/^[a-f0-9]{64}$/u);
const sqlstate = z.string().regex(/^[A-Z0-9]{5}$/u);
// Diagnostics carry an allowlisted failure code, never driver or exception text: free text can hold
// personal or source content. A code may carry one identity or receipt hash, as the database emits them.
const failureCodeShape = '[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+';
const failureCodePattern = new RegExp(`^${failureCodeShape}(?:: (?:identity|receipt) [a-f0-9]{64}|:[a-f0-9]{64})?$`, 'u');
const failureCodePrefix = new RegExp(`^${failureCodeShape}(?=:)`, 'u');
export const PERSON_READ_FAILED_CODE = 'PERSON_READ_FAILED';
/** Reduces any failure text to an allowlisted code; unrecognised text becomes PERSON_READ_FAILED. */
export function personFailureCode(message: unknown): string {
  if (typeof message !== 'string') return PERSON_READ_FAILED_CODE;
  if (message.length <= 200 && failureCodePattern.test(message)) return message;
  return failureCodePrefix.exec(message.slice(0, 200))?.[0] ?? PERSON_READ_FAILED_CODE;
}
const failureMessage = z.string().max(4000).transform(personFailureCode);
/** Opaque id joining a client-visible failure to its server log entry. */
const correlationId = z.uuid().optional();
export const personIdentityDiagnosticSchema = z.object({ identityKey, canonicalId: z.uuid().nullable(), reason: z.enum([
  'PERSON_LEGACY_RECONCILIATION_REQUIRED', 'PERSON_IDENTITY_PUBLICATION_MISMATCH', 'PERSON_IDENTITY_PROOF_STALE',
]), sqlstate: sqlstate.nullable().optional(), publicationHash: identityKey.nullable().optional() }).strict();
export const personRegisterDiagnosticSchema = z.object({ receiptHash: identityKey,
  reason: z.literal('PERSON_RECEIPT_MANIFEST_INVALID'), sqlstate: sqlstate }).strict();
export const personHydrationDiagnosticSchema = z.object({ identityKey, canonicalId: z.uuid().nullable(), publicationHash: identityKey.nullable(),
  reason: z.literal('PERSON_IDENTITY_PUBLICATION_MISMATCH'), sqlstate: sqlstate.nullable(), message: failureMessage, correlationId }).strict();
const diagnostics = {
  diagnostics: z.array(personIdentityDiagnosticSchema).max(100).optional(),
  diagnosticCount: z.number().int().nonnegative().optional(),
  nextDiagnosticCursor: identityKey.nullable().optional(),
  hasMoreDiagnostics: z.boolean().optional(),
  registerDiagnostics: z.array(personRegisterDiagnosticSchema).max(100).optional(),
  registerDiagnosticCount: z.number().int().nonnegative().optional(),
  nextRegisterDiagnosticCursor: identityKey.nullable().optional(),
  hasMoreRegisterDiagnostics: z.boolean().optional(),
  hydrationDiagnostics: z.array(personHydrationDiagnosticSchema).max(100).optional(),
  hydrationDiagnosticCount: z.number().int().nonnegative().optional(),
  nextHydrationDiagnosticCursor: identityKey.nullable().optional(),
  hasMoreHydrationDiagnostics: z.boolean().optional(),
};
export const personReadinessSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('ready'), revision: personPublicationRevisionSchema, reason: z.null(),
    acceptedCount: z.number().int().nonnegative(), ...diagnostics }).strict(),
  z.object({ state: z.literal('absent'), revision: z.null(), reason: z.null(), ...diagnostics }).strict(),
  z.object({ state: z.literal('revoked'), revision: z.null(), reason: z.null(), ...diagnostics }).strict(),
  z.object({ state: z.literal('not_requested'), revision: z.null(), reason: z.null() }).strict(),
  z.object({ state: z.literal('unavailable'), revision: z.null(), reason: z.literal('PERSON_READ_FAILED'),
    operatorDiagnostic: z.object({ sqlstate: sqlstate.nullable(), message: failureMessage, correlationId }).strict() }).strict(),
  z.object({ state: z.literal('unreconciled'), revision: z.null(), reason: z.enum([
    'PERSON_PUBLICATION_HEAD_MISSING', 'PERSON_PUBLICATION_HEAD_MISMATCH',
    'PERSON_RECEIPT_MANIFEST_INVALID',
  ]), ...diagnostics }).strict(),
]).superRefine((value, context) => {
  if (value.state === 'unavailable' || value.state === 'not_requested') return;
  const rows = value.diagnostics;
  if (!(rows === undefined && value.diagnosticCount === undefined && value.nextDiagnosticCursor === undefined)
    && (!rows || value.diagnosticCount === undefined || value.nextDiagnosticCursor === undefined
    || rows.length > value.diagnosticCount || new Set(rows.map(row => row.identityKey)).size !== rows.length
    || rows.some((row, index) => index > 0 && row.identityKey <= rows[index - 1].identityKey)
    || value.nextDiagnosticCursor !== null && (rows.length === 0 || value.nextDiagnosticCursor !== rows.at(-1)?.identityKey)
    || value.hasMoreDiagnostics !== undefined && value.hasMoreDiagnostics !== (value.nextDiagnosticCursor !== null))) {
    context.addIssue({ code: 'custom', message: 'PERSON_READINESS_DIAGNOSTICS_INVALID' });
  }
  const registerRows = value.registerDiagnostics;
  if (!(registerRows === undefined && value.registerDiagnosticCount === undefined && value.nextRegisterDiagnosticCursor === undefined)
    && (!registerRows || value.registerDiagnosticCount === undefined || value.nextRegisterDiagnosticCursor === undefined
    || registerRows.length > value.registerDiagnosticCount
    || new Set(registerRows.map(row => row.receiptHash)).size !== registerRows.length
    || registerRows.some((row, index) => index > 0 && row.receiptHash <= registerRows[index - 1].receiptHash)
    || value.nextRegisterDiagnosticCursor !== null && (!registerRows.length || value.nextRegisterDiagnosticCursor !== registerRows.at(-1)?.receiptHash)
    || value.hasMoreRegisterDiagnostics !== undefined && value.hasMoreRegisterDiagnostics !== (value.nextRegisterDiagnosticCursor !== null))) {
    context.addIssue({ code: 'custom', message: 'PERSON_REGISTER_DIAGNOSTICS_INVALID' });
  }
  const hydrationRows = value.hydrationDiagnostics;
  if (!(hydrationRows === undefined && value.hydrationDiagnosticCount === undefined && value.nextHydrationDiagnosticCursor === undefined)
    && (!hydrationRows || value.hydrationDiagnosticCount === undefined || value.nextHydrationDiagnosticCursor === undefined
      || hydrationRows.length > value.hydrationDiagnosticCount
      || new Set(hydrationRows.map(row => row.identityKey)).size !== hydrationRows.length
      || hydrationRows.some((row, index) => index > 0 && row.identityKey <= hydrationRows[index - 1].identityKey)
      || value.nextHydrationDiagnosticCursor !== null && (!hydrationRows.length || value.nextHydrationDiagnosticCursor !== hydrationRows.at(-1)?.identityKey)
      || value.hasMoreHydrationDiagnostics !== undefined && value.hasMoreHydrationDiagnostics !== (value.nextHydrationDiagnosticCursor !== null))) {
    context.addIssue({ code: 'custom', message: 'PERSON_HYDRATION_DIAGNOSTICS_INVALID' });
  }
});

export function hasPersonReadinessDiagnostic(value: PersonReadiness): boolean {
  return value.state === 'unavailable' || value.state === 'unreconciled'
    || 'diagnosticCount' in value && (value.diagnosticCount ?? 0) > 0
    || 'registerDiagnosticCount' in value && (value.registerDiagnosticCount ?? 0) > 0
    || 'hydrationDiagnosticCount' in value && (value.hydrationDiagnosticCount ?? 0) > 0;
}

export type PersonReadiness = z.infer<typeof personReadinessSchema>;

export const personReadDiagnosticSchema = z.object({ sqlstate: sqlstate.nullable(),
  message: failureMessage, reader: z.string().min(1).max(200), correlationId }).strict();
export type PersonReadDiagnostic = z.infer<typeof personReadDiagnosticSchema>;

/** Legacy array/source consumers receive a failure carrying the usable partial result. */
export class PersonReadUnavailableError<T = unknown> extends Error {
  readonly diagnostic: PersonReadDiagnostic;
  readonly partialResult: T;
  constructor(diagnostic: PersonReadDiagnostic, partialResult: T) {
    super('PERSON_READ_UNAVAILABLE');
    this.name = 'PersonReadUnavailableError';
    this.diagnostic = personReadDiagnosticSchema.parse(safePersonReadDiagnostic(diagnostic));
    this.partialResult = partialResult;
  }
}

function safeSqlstate(value: unknown): string | null {
  return typeof value === 'string' && sqlstate.safeParse(value).success ? value : null;
}
function safeCorrelation(value: unknown): { correlationId?: string } {
  return typeof value === 'string' && z.uuid().safeParse(value).success ? { correlationId: value } : {};
}

/** Restricts a diagnostic built outside the schema to its code, SQLSTATE, reader and correlation id. */
export function safePersonReadDiagnostic(value: PersonReadDiagnostic): PersonReadDiagnostic {
  return { sqlstate: safeSqlstate(value.sqlstate), message: personFailureCode(value.message),
    reader: typeof value.reader === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/u.test(value.reader) ? value.reader : 'person_read',
    ...safeCorrelation(value.correlationId) };
}

/** The same restriction for a readiness value about to be logged or returned. */
export function safePersonReadiness(value: PersonReadiness): PersonReadiness {
  if (value.state === 'unavailable') {
    return { ...value, operatorDiagnostic: { sqlstate: safeSqlstate(value.operatorDiagnostic.sqlstate),
      message: personFailureCode(value.operatorDiagnostic.message), ...safeCorrelation(value.operatorDiagnostic.correlationId) } };
  }
  if ('hydrationDiagnostics' in value && value.hydrationDiagnostics) {
    return { ...value, hydrationDiagnostics: value.hydrationDiagnostics.map(row => ({ ...row,
      sqlstate: safeSqlstate(row.sqlstate), message: personFailureCode(row.message),
      ...('correlationId' in row ? safeCorrelation(row.correlationId) : {}) })) };
  }
  return value;
}

export function personDiagnosticFromReadiness(value: PersonReadiness, reader: string,
  requestedIdentityKeys?: readonly string[]): PersonReadDiagnostic | null {
  if (value.state === 'unavailable') return safePersonReadDiagnostic({ ...value.operatorDiagnostic, reader });
  if (value.state === 'unreconciled') {
    const receipt = value.registerDiagnostics?.[0];
    return { sqlstate: receipt?.sqlstate ?? 'P0001',
      message: receipt ? `${value.reason}:${receipt.receiptHash}` : value.reason, reader };
  }
  if (requestedIdentityKeys && 'diagnostics' in value) {
    const diagnostic = value.diagnostics?.find(row => requestedIdentityKeys.includes(row.identityKey)
      && row.reason !== 'PERSON_IDENTITY_PROOF_STALE');
    if (diagnostic) return { sqlstate: diagnostic.sqlstate ?? 'P0001',
      message: `${diagnostic.reason}:${diagnostic.identityKey}`, reader };
    const hydration = value.hydrationDiagnostics?.find(row => requestedIdentityKeys.includes(row.identityKey));
    if (hydration) return safePersonReadDiagnostic({ sqlstate: hydration.sqlstate, message: hydration.message, reader,
      ...(hydration.correlationId ? { correlationId: hydration.correlationId } : {}) });
  }
  return null;
}

export function personDiagnosticFromError(error: unknown, reader: string): PersonReadDiagnostic {
  if (error instanceof PersonReadUnavailableError) return error.diagnostic;
  const failure = personReadFailure(error);
  if (failure.state !== 'unavailable') throw new Error('PERSON_READINESS_INVALID');
  return safePersonReadDiagnostic({ ...failure.operatorDiagnostic, reader });
}

export function personHydrationDiagnosticPage(rows: z.infer<typeof personHydrationDiagnosticSchema>[], after: string | null = null, limit = 100) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || after !== null && !identityKey.safeParse(after).success) {
    throw new Error('INVALID_PERSON_READINESS_REQUEST');
  }
  const unique = [...new Map(rows.map(row => [row.identityKey, row])).values()].sort((a, b) => a.identityKey.localeCompare(b.identityKey));
  const scanned = unique.filter(row => after === null || row.identityKey > after).slice(0, limit + 1);
  const diagnostics = scanned.slice(0, limit), hasMore = scanned.length > limit;
  return { diagnostics, diagnosticCount: unique.length, hasMore, nextCursor: hasMore ? diagnostics.at(-1)!.identityKey : null };
}

/** Restricted combined-reader boundary; strict person operations must retain the original failure.
 *  The diagnostic keeps only the SQLSTATE, an allowlisted code and a new correlation id; the exception
 *  text itself stays on the thrown error and never enters diagnostics, telemetry or responses. */
export function personReadFailure(error: unknown): PersonReadiness {
  const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
  const detail = z.object({ code: z.unknown().optional(), message: z.unknown().optional() }).passthrough().safeParse(cause);
  const message = detail.success && detail.data.message !== undefined ? detail.data.message
    : error instanceof Error ? error.message : undefined;
  return { state: 'unavailable', revision: null, reason: 'PERSON_READ_FAILED', operatorDiagnostic: {
    sqlstate: detail.success ? safeSqlstate(detail.data.code) : null,
    message: personFailureCode(message), correlationId: globalThis.crypto.randomUUID(),
  } };
}

/** Server/operator telemetry only; never include these details in public profiles or citations. */
export function logPersonReadiness(value: PersonReadiness, path: string, identity?: { identityKey: string; canonicalId: string | null }): void {
  if (hasPersonReadinessDiagnostic(value)) {
    console.warn(JSON.stringify({ event: 'person_readiness', path, ...identity, personReadiness: safePersonReadiness(value) }));
  }
}
