import { prepareAppointmentEvidence, type AppointmentSources } from './appointment-evidence-package';
import { sha256, stableJson, type PassageMention, type VerifiedProfile } from './discovery';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';

export const tenureEvidenceEnabled = () => process.env.ENTITY_TENURE_EVIDENCE_ENABLED === 'true';
// Only deeply frozen objects issued by this parser can reuse their source verification.
// JSON rows and caller-supplied flags never acquire this private provenance marker.
const issuedEvidence = new WeakMap<object, { notBefore: number; expiresAt: number }>();

export interface TenureEvent {
  eventId: string; authorityId: string; position: string;
  kind: 'appointment_effective' | 'term_start' | 'term_end';
  date: string; datePrecision: 'day'; sourceUrl: string; sourceSha256: string; sourceText: string;
}
export interface TenureInterval {
  intervalId: string; authorityId: string; position: string; startDate: string; endDate: string;
  startEventId: string; endEventId: string; startMeaning: 'reported_start'; endMeaning: 'reported_end';
  boundaryPrecision: 'day_time_unknown';
}
export interface TenurePeriodCitation {
  intervalId: string; position: string; startDate: string; endDate: string; boundaryPrecision: 'day_time_unknown';
  sourceUrl: string; sourceSha256: string; sourceText: string;
}

function dayKey(text: string): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const match = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/.exec(text);
  if (!match) throw new Error('TENURE_INVALID_DATE');
  const day = Number(match[1]); const month = months.indexOf(match[2]); const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month, day));
  if (month < 0 || year < 1900 || date.getUTCDate() !== day || date.getUTCMonth() !== month || date.getUTCFullYear() !== year) {
    throw new Error('TENURE_INVALID_DATE');
  }
  return date.toISOString().slice(0, 10);
}
function validDay(day: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const date = new Date(day + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day;
}

/** Authority comes from the retained official cross-register proof, never the caller's ID or a surname. */
export function prepareTenureEvidence(sources: AppointmentSources, authorityId: string, now = Date.now()) {
  if (Object.keys(sources).some(key => !['biography', 'ministers', 'members', 'profile', 'parties'].includes(key))) {
    throw new Error('TENURE_SOURCE_NOT_APPROVED');
  }
  const proof = prepareAppointmentEvidence(sources, now);
  if (proof.authorityId !== authorityId) throw new Error('TENURE_AUTHORITY_PROOF_MISMATCH');
  const quote = proof.evidence[0];
  const position = proof.appointment.title;
  const event = (kind: TenureEvent['kind'], date: string): TenureEvent => ({
    eventId: sha256(stableJson([proof.identityKey, kind, date, position, quote.sourceSha256])),
    authorityId: proof.authorityId, position, kind, date, datePrecision: 'day',
    sourceUrl: quote.sourceUrl, sourceSha256: quote.sourceSha256, sourceText: quote.sourceText,
  });
  const events = [event('appointment_effective', proof.appointment.effectiveDate)];
  const intervals: TenureInterval[] = [];
  const unresolved = [{ authorityId: proof.authorityId, position, knownStart: proof.appointment.effectiveDate,
    knownEnd: null, reason: 'missing_departure' as const }];
  // Resolve "this position" only inside the same explicitly attributed appointment paragraph.
  const firstPeriod = quote.sourceText.indexOf('.');
  const remaining = quote.sourceText.slice(firstPeriod + 1).trim();
  if (remaining) {
    const previous = /^(?:He|She) also held this position from (\d{1,2} [A-Za-z]+ \d{4}) to (\d{1,2} [A-Za-z]+ \d{4})\.$/.exec(remaining);
    if (!previous) throw new Error('TENURE_HISTORY_UNSUPPORTED_OR_CONFLICTING');
    const startDate = dayKey(previous[1]); const endDate = dayKey(previous[2]);
    if (startDate >= endDate || endDate >= proof.appointment.effectiveDate) throw new Error('TENURE_CONFLICTING_DATES');
    const start = event('term_start', startDate); const end = event('term_end', endDate);
    events.push(start, end);
    intervals.push({ intervalId: sha256(stableJson([proof.identityKey, start.eventId, end.eventId])),
      authorityId: proof.authorityId, position, startDate, endDate, startEventId: start.eventId, endEventId: end.eventId,
      startMeaning: 'reported_start', endMeaning: 'reported_end', boundaryPrecision: 'day_time_unknown' });
  }
  const body = { version: 'tenure-evidence-v2' as const, state: 'corroborated_candidate' as const, clientVisible: false as const,
    identityKey: proof.identityKey, authorityId: proof.authorityId, name: proof.name, events, intervals, unresolved, sources };
  const result = freezeEvidence(structuredClone({ ...body, packageSha256: sha256(stableJson(body)) }));
  const capturedAt = Object.values(sources).map(source => Date.parse(source.retrievedAt));
  issuedEvidence.set(result, { notBefore: Math.max(...capturedAt), expiresAt: Math.min(...capturedAt) + 7 * 86400000 });
  return result;
}
export type TenureEvidence = ReturnType<typeof prepareTenureEvidence>;

export function verifyTenureEvidence(input: TenureEvidence, now = Date.now()): TenureEvidence {
  const issued = issuedEvidence.get(input);
  if (issued && now >= issued.notBefore && now < issued.expiresAt) return input;
  const rebuilt = prepareTenureEvidence(input.sources, input.authorityId, now);
  if (stableJson(rebuilt) !== stableJson(input)) throw new Error('TENURE_PACKAGE_MISMATCH');
  return rebuilt;
}

function freezeEvidence<T>(value: T): T {
  if (value && typeof value === 'object') { Object.values(value).forEach(freezeEvidence); Object.freeze(value); }
  return value;
}

/** A period check is necessary but insufficient to allocate a passage to an identity. */
export function checkAttribution(input: TenureEvidence, passageDate: string, position: string, now = Date.now()) {
  if (!validDay(passageDate) || !Number.isFinite(now) || passageDate > new Date(now).toISOString().slice(0, 10)) {
    return { eligible: false as const, reason: 'invalid_passage_date', matchingInterval: null };
  }
  let evidence: TenureEvidence;
  try { evidence = verifyTenureEvidence(input, now); }
  catch { return { eligible: false as const, reason: 'unverified_tenure_evidence', matchingInterval: null }; }
  const matches = evidence.intervals.filter(interval => interval.position === position
    && passageDate > interval.startDate && passageDate < interval.endDate);
  if (matches.length !== 1) return { eligible: false as const, reason: 'outside_supported_interval_or_unknown_boundary', matchingInterval: null };
  return { eligible: true as const, reason: 'inside_source_reported_period', matchingInterval: matches[0] };
}

export function tenurePeriodCitations(evidence: TenureEvidence): TenurePeriodCitation[] {
  return evidence.intervals.map(interval => {
    const source = evidence.events.find(event => event.eventId === interval.startEventId)!;
    return { intervalId: interval.intervalId, position: interval.position, startDate: interval.startDate, endDate: interval.endDate,
      boundaryPrecision: interval.boundaryPrecision, sourceUrl: source.sourceUrl, sourceSha256: source.sourceSha256, sourceText: source.sourceText };
  });
}

/** Exact mention, local role and bounded dates are required; current directory party fields authorize no historical claims. */
export function allocateTenureMention(profile: VerifiedProfile, input: TenureEvidence, mention: PassageMention, now = Date.now()) {
  const reject = (reason: string) => ({ state: 'deferred' as const, reason, identityKey: null, period: null });
  let evidence: TenureEvidence;
  try { evidence = verifyTenureEvidence(input, now); } catch { return reject('unverified_tenure_evidence'); }
  if (!profile.existingEntityId || Date.parse(profile.expiresAt) <= now || evidence.identityKey !== profile.identityKey || evidence.name !== profile.name
    || evidence.sources.members.sourceSha256 !== profile.evidence.sourceSha256) return reject('tenure_identity_mismatch');
  const chars = Array.from(mention.text); const { name, context } = mention;
  if (sha256(mention.text) !== mention.contentSha256 || normalizeEntityName(name.text) !== normalizeEntityName(profile.name)
    || !Number.isInteger(name.start) || !Number.isInteger(name.end) || name.start < 0 || name.end <= name.start
    || chars.slice(name.start, name.end).join('') !== name.text || !Number.isInteger(context.start) || !Number.isInteger(context.end)
    || context.start < 0 || context.start > name.start || context.end < name.end || context.end > chars.length
    || context.end - context.start > 2000) return reject('tenure_passage_mismatch');
  const timestamp = Date.parse(mention.publishedAt);
  if (!Number.isFinite(timestamp) || timestamp > now) return reject('invalid_passage_date');
  const utcDay = new Date(timestamp).toISOString().slice(0, 10);
  const localDay = new Date(timestamp + 2 * 3600000).toISOString().slice(0, 10);
  const prefix = normalizeEntityName(chars.slice(Math.max(context.start, name.start - 120), name.start).join(''));
  const suffix = normalizeEntityName(chars.slice(name.end, Math.min(context.end, name.end + 120)).join(''));
  if (/^(?:foundation|municipality|school|university)\b/.test(suffix)) return reject('place_or_organization_reference');
  const matches = evidence.intervals.filter(interval => utcDay > interval.startDate && utcDay < interval.endDate
    && localDay > interval.startDate && localDay < interval.endDate
    && roleAdjoinsName(prefix, suffix, normalizeEntityName(interval.position)));
  if (matches.length !== 1) return reject('insufficient_bounded_tenure_context');
  const period = tenurePeriodCitations(evidence).find(period => period.intervalId === matches[0].intervalId)!;
  return { state: 'allocated' as const, reason: 'name_role_and_bounded_tenure', identityKey: profile.identityKey, period };
}

function roleAdjoinsName(prefix: string, suffix: string, role: string) {
  const before = prefix.replace(/ (?:mr|ms|mrs|dr)$/, '');
  return before === role || before.endsWith(' ' + role) || suffix === role || suffix.startsWith(role + ' ');
}
