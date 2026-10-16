import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';

// ---------------------------------------------------------------------------
// Official appointment evidence — Phase 3.7
//
// Source-bound, offline parser for official government appointment
// announcements from supported SAnews.gov.za captures. Other formats defer.
//
// Every record preserves its source URL, retrieval timestamp, SHA256, and
// the exact supporting text.  Dates are always source-bound: announcement
// dates are distinct from effective dates, and missing departure dates are
// never interpreted as proof of continued tenure.
//
// Identity linking to Parliament authority IDs requires evidence beyond
// a similar name.  Records without such evidence carry `authorityId: null`
// and an explicit `identityEvidence` gap description. All records remain deferred.
// ---------------------------------------------------------------------------

export const APPOINTMENT_SOURCE_VERSION = 'official-appointments-v2';

// ---- Source metadata ----

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime({ offset: true });
const url = z.string().url();
const text = z.string().min(1).max(500);
const longText = z.string().min(1).max(20_000);

export const sourceMetadataSchema = z.object({
  sourceUrl: url,
  sourceSha256: digest,
  retrievedAt: timestamp,
  publisherName: text,
  publisherUrl: url,
  publicationDate: z.string().min(1).max(100),
  contentType: z.enum(['announcement', 'swearing_in', 'gazette_notice', 'other']),
}).strict();
export type SourceMetadata = z.infer<typeof sourceMetadataSchema>;

// ---- Appointment record ----

export const appointmentRecordSchema = z.object({
  // Source binding
  sourceUrl: url,
  sourceSha256: digest,
  sourceText: longText, // Exact text establishing this appointment

  // Person identity
  personName: text,
  parliamentAuthorityId: z.string().nullable(), // Linked Parliament register authority ID
  identityEvidence: z.string().nullable(), // How the link was established, or why it wasn't

  // Position
  position: text, // e.g., "Minister of Finance"
  positionType: z.enum(['minister', 'deputy_minister', 'deputy_president']),

  // Dates — always source-bound, never inferred
  announcementDate: z.string().nullable(), // When the appointment was announced
  announcementDateEvidence: z.string().nullable(),
  effectiveDate: z.string().nullable(), // Explicit effective date; a ceremony reference alone is insufficient
  effectiveDateEvidence: z.string().nullable(),
  departureDate: z.string().nullable(), // When the position was vacated
  departureDateEvidence: z.string().nullable(),

  // Processing
  deferralReason: z.string().nullable(), // Why deferred instead of accepted
}).strict();
export type AppointmentRecord = z.infer<typeof appointmentRecordSchema>;

// ---- Parse result ----

export interface AppointmentParseResult {
  source: SourceMetadata;
  records: AppointmentRecord[];
  deferrals: Array<{ reason: string; detail: string }>;
}

// ---- Source format detectors ----

type SourceFormat = 'sanews_cabinet_list' | 'sanews_reshuffle' | 'unknown';

function detectFormat(html: string): SourceFormat {
  if (html.includes('sanews.gov.za')) {
    if (html.includes('The new National Executive') || html.includes('the following appointments to the National Executive')) {
      return 'sanews_cabinet_list';
    }
    if (html.includes('In terms of the powers that are vested in me by Section') && html.includes('I have decided to appoint')) {
      return 'sanews_reshuffle';
    }
  }
  return 'unknown';
}

// ---- Parsers ----

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Extract the publication date from an SAnews article. */
function extractPublicationDate(html: string): string | null {
  // Pattern: "Sunday, June 30, 2024" or "Monday, July 1, 2024"
  const match = html.match(/([A-Z][a-z]+day, [A-Z][a-z]+ \d{1,2}, \d{4})/);
  return match ? match[1] : null;
}

/** Parse a name like "Mr Enoch Godongwana" or "Ms Siviwe Gwarube" or
 *  "Dr Pakishe Aaron Motsoaledi" to extract the name without title prefix. */
function normalizePersonName(raw: string): string {
  return raw
    .replace(/^(?:Mr|Mrs|Ms|Dr|Prof|Inkosi|Adv)\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Parse the 2024 full cabinet announcement list from SAnews. */
function parseSanewsCabinetList(
  html: string,
  sourceUrl: string,
  retrievedAt: string,
): AppointmentParseResult {
  const sourceSha256 = sha256(html);
  const pubDate = extractPublicationDate(html);
  const publicationDate = pubDate ?? 'unknown';

  const source: SourceMetadata = {
    sourceUrl,
    sourceSha256,
    retrievedAt,
    publisherName: 'SAnews.gov.za',
    publisherUrl: 'https://www.sanews.gov.za',
    publicationDate,
    contentType: 'announcement',
  };

  const records: AppointmentRecord[] = [];
  const deferrals: AppointmentParseResult['deferrals'] = [];

  // Extract the cabinet list section
  const listStart = html.indexOf('The new National Executive');
  if (listStart < 0) {
    deferrals.push({ reason: 'FORMAT_CHANGED', detail: 'Could not locate cabinet list section in SAnews article' });
    return { source, records, deferrals };
  }

  const listSection = html.slice(listStart);

  // Match <li>The Minister of X is Y.</li>
  // and    <li>The Deputy Minister of X is Y.</li>
  // and    <li>The Deputy Ministers of X are A and B.</li>
  // and    <li>The Deputy President is X.</li>
  const liPattern = /<li>([^<]+)<\/li>/gi;
  const POSITION_LABELS = '(Minister|Deputy\\s+Minister|Deputy\\s+Ministers|Deputy\\s+President)';
  const titlePattern = new RegExp(
    `^The\\s+${POSITION_LABELS}(?:\\s+of\\s+([^.]+))?\\s+(is|are)\\s+([^.]+)\\.$`,
  );

  let liMatch;
  const matches: Array<{ name: string; positionType: string; portfolio: string; sourceText: string }> = [];
  while ((liMatch = liPattern.exec(listSection)) !== null) {
    const text = liMatch[1].trim();
    const titleMatch = text.match(titlePattern);
    if (!titleMatch) continue;

    const posLabel = titleMatch[1].trim();
    const portfolio = (titleMatch[2] ?? '').trim();
    const verb = titleMatch[3]; // 'is' or 'are'
    const names = titleMatch[4].trim();

    // Source text from the raw <li> element with surrounding context
    const matchIndex = liMatch.index;
    const sourceText = (listSection.slice(
      Math.max(0, matchIndex - 20),
      Math.min(listSection.length, matchIndex + liMatch[0].length + 20),
    )).trim();

    // Handle plural deputies: "A and B" or single names
    if (verb === 'are') {
      // Split on " and " for multiple deputies
      // Use index-based split to avoid regex backtracking warnings
      const andIdx = names.indexOf(' and ');
      const parts = andIdx >= 0
        ? [names.slice(0, andIdx), names.slice(andIdx + 5)]
        : [names];
      for (const part of parts) {
        const name = part.trim();
        if (name.length >= 3) {
          matches.push({ name, positionType: posLabel, portfolio, sourceText });
        }
      }
    } else {
      matches.push({ name: names, positionType: posLabel, portfolio, sourceText });
    }
  }

  if (matches.length === 0) {
    deferrals.push({ reason: 'UNSUPPORTED_LIST_FORMAT', detail: 'Could not parse appointment list from SAnews article' });
    return { source, records, deferrals };
  }

  for (const m of matches) {
    const personName = normalizePersonName(m.name);
    let position: string;
    let pt: AppointmentRecord['positionType'];

    if (m.positionType.toLowerCase() === 'deputy president') {
      position = 'Deputy President';
      pt = 'deputy_president';
    } else if (m.positionType.toLowerCase().startsWith('deputy')) {
      position = m.portfolio ? `Deputy Minister of ${m.portfolio}` : 'Deputy Minister';
      pt = 'deputy_minister';
    } else {
      position = m.portfolio ? `Minister of ${m.portfolio}` : 'Minister';
      pt = 'minister';
    }

    records.push({
      sourceUrl,
      sourceSha256,
      sourceText: m.sourceText,
      personName,
      parliamentAuthorityId: null,
      identityEvidence: 'This source establishes no Parliament authority identifier. Name similarity is insufficient to bind a canonical identity.',
      position,
      positionType: pt,
      announcementDate: null,
      announcementDateEvidence: null,
      effectiveDate: null,
      effectiveDateEvidence: null,
      departureDate: null,
      departureDateEvidence: null,
      deferralReason: 'IDENTITY_AND_EFFECTIVE_DATE_UNPROVEN',
    });
  }

  return { source, records, deferrals };
}

/** Parse a specific SAnews reshuffle article with Section 91/93 constitutional references. */
function parseSanewsReshuffle(
  html: string,
  sourceUrl: string,
  retrievedAt: string,
): AppointmentParseResult {
  const sourceSha256 = sha256(html);
  const pubDate = extractPublicationDate(html);
  const publicationDate = pubDate ?? 'unknown';

  const source: SourceMetadata = {
    sourceUrl,
    sourceSha256,
    retrievedAt,
    publisherName: 'SAnews.gov.za',
    publisherUrl: 'https://www.sanews.gov.za',
    publicationDate,
    contentType: 'swearing_in',
  };

  const records: AppointmentRecord[] = [];
  const deferrals: AppointmentParseResult['deferrals'] = [];

  // Extract individual appointment statements.
  // Names: 2-4 capitalized words, optionally with title prefix
  const NAME_PAT = '(?:(?:Mr|Mrs|Ms|Dr|Prof|Adv)\\s+)?([A-Z][a-z]+(?:\\s+[A-Z][a-z]+){1,3})';
  const POS_PAT = '(Minister|Deputy\\s+Minister)';
  const PORTFOLIO_PAT = '(?:\\s+of\\s+(.+?))?';
  const SEP_PAT = `(?=;|[”“]|\\s+and\\s+(?:(?:Mr|Mrs|Ms|Dr|Prof|Adv)\\s+)?[A-Z][a-z]+(?:\\s+[A-Z][a-z]+){1,3}(?:,|\\s+to\\s+be))`;

  const toBePattern = new RegExp(`${NAME_PAT}\\s+to\\s+be\\s+${POS_PAT}${PORTFOLIO_PAT}${SEP_PAT}`, 'g');
  const commaPattern = new RegExp(`${NAME_PAT},\\s+${POS_PAT}${PORTFOLIO_PAT}${SEP_PAT}`, 'g');

  let match;
  const ministerMatches: Array<{ name: string; positionType: string; portfolio: string; sourceText: string }> = [];

  // Try "to be" pattern first
  while ((match = toBePattern.exec(html)) !== null) {
    const name = match[1].trim();
    const posType = match[2].trim();
    const portfolio = (match[3] ?? '').trim();
    // Skip lines that look like artifacts
    if (name.length < 5 || name.length > 80) continue;
    if (name.includes('President') || name.includes('Section') || name.includes('Constitution')) continue;
    ministerMatches.push({ name, positionType: posType, portfolio: portfolio.replace(/,$/, ''), sourceText: match[0] });
  }

  // Then try comma pattern for list-continuation deputies
  while ((match = commaPattern.exec(html)) !== null) {
    const name = match[1].trim();
    const posType = match[2].trim();
    const portfolio = (match[3] ?? '').trim();
    if (name.length < 5 || name.length > 80) continue;
    if (name.includes('President') || name.includes('Section') || name.includes('Constitution')) continue;
    ministerMatches.push({ name, positionType: posType, portfolio: portfolio.replace(/,$/, ''), sourceText: match[0] });
  }

  if (ministerMatches.length === 0) {
    deferrals.push({ reason: 'NO_APPOINTMENT_STATEMENT', detail: 'Could not locate Section 91/93 appointment statements in article' });
    return { source, records, deferrals };
  }

  // Publication and ceremony references do not establish a legal effective date.
  // Keep these candidates deferred until explicit dated evidence is joined.
  const effectiveDate = null;
  const effectiveDateEvidence = null;

  for (const m of ministerMatches) {
    const personName = normalizePersonName(m.name);
    let position: string;
    let pt: AppointmentRecord['positionType'];

    if (m.positionType.toLowerCase().startsWith('deputy')) {
      position = m.portfolio ? `Deputy Minister of ${m.portfolio}` : 'Deputy Minister';
      pt = 'deputy_minister';
    } else {
      position = m.portfolio ? `Minister of ${m.portfolio}` : 'Minister';
      pt = 'minister';
    }

    const sourceText = m.sourceText;

    records.push({
      sourceUrl,
      sourceSha256,
      sourceText,
      personName,
      parliamentAuthorityId: null,
      identityEvidence: 'This source establishes no Parliament authority identifier. Name similarity is insufficient to bind a canonical identity.',
      position,
      positionType: pt,
      announcementDate: null,
      announcementDateEvidence: null,
      effectiveDate,
      effectiveDateEvidence,
      departureDate: null,
      departureDateEvidence: null,
      deferralReason: 'IDENTITY_AND_EFFECTIVE_DATE_UNPROVEN',
    });
  }

  return { source, records, deferrals };
}

/** Parse an unknown-format HTML source — best-effort extraction with deferrals. */
function parseUnknownFormat(
  html: string,
  sourceUrl: string,
  retrievedAt: string,
): AppointmentParseResult {
  const sourceSha256 = sha256(html);
  const pubDate = extractPublicationDate(html);

  const source: SourceMetadata = {
    sourceUrl,
    sourceSha256,
    retrievedAt,
    publisherName: 'Unknown',
    publisherUrl: new URL(sourceUrl).origin,
    publicationDate: pubDate ?? 'unknown',
    contentType: 'other',
  };

  return {
    source,
    records: [],
    deferrals: [{ reason: 'UNSUPPORTED_SOURCE_FORMAT', detail: 'No parser available for this source format' }],
  };
}

// ---- Public API ----

/** Parse an official appointment source. Accepts raw HTML and produces
 *  source-bound records with explicit dates and deferral reasons. */
export function parseAppointmentSource(
  rawHtml: string,
  sourceUrl: string,
  retrievedAt: string,
): AppointmentParseResult {
  if (Buffer.byteLength(rawHtml) > 2_000_000) {
    return {
      source: {
        sourceUrl, sourceSha256: sha256(rawHtml), retrievedAt,
        publisherName: 'Unknown', publisherUrl: '', publicationDate: 'unknown', contentType: 'other',
      },
      records: [],
      deferrals: [{ reason: 'SOURCE_TOO_LARGE', detail: 'Raw HTML exceeds 2 MB limit' }],
    };
  }

  if (!z.string().datetime({ offset: true }).safeParse(retrievedAt).success) {
    return {
      source: {
        sourceUrl, sourceSha256: sha256(rawHtml), retrievedAt,
        publisherName: 'Unknown', publisherUrl: '', publicationDate: 'unknown', contentType: 'other',
      },
      records: [],
      deferrals: [{ reason: 'INVALID_RETRIEVAL_TIMESTAMP', detail: 'retrievedAt must be ISO 8601 with offset' }],
    };
  }

  const parsedUrl = z.string().url().safeParse(sourceUrl);
  if (!parsedUrl.success) throw new Error('INVALID_SOURCE_URL');
  const location = new URL(sourceUrl);
  if (location.protocol !== 'https:' || location.hostname !== 'www.sanews.gov.za'
      || location.port || location.username || location.password) {
    return parseUnknownFormat(rawHtml, sourceUrl, retrievedAt);
  }

  const format = detectFormat(rawHtml);
  switch (format) {
    case 'sanews_cabinet_list':
      return parseSanewsCabinetList(rawHtml, sourceUrl, retrievedAt);
    case 'sanews_reshuffle':
      return parseSanewsReshuffle(rawHtml, sourceUrl, retrievedAt);
    default:
      return parseUnknownFormat(rawHtml, sourceUrl, retrievedAt);
  }
}

/** Validate that a parse result is internally consistent and all source-bound
 *  claims can be verified against the original HTML. */
export function validateAppointmentResult(
  result: AppointmentParseResult,
  originalHtml: string,
): string | null {
  const recomputed = sha256(originalHtml);
  if (recomputed !== result.source.sourceSha256) return 'SOURCE_SHA256_MISMATCH';

  if (!sourceMetadataSchema.safeParse(result.source).success
      || !z.array(appointmentRecordSchema).safeParse(result.records).success) {
    return 'INVALID_RESULT_SCHEMA';
  }
  for (const record of result.records) {
    if (!originalHtml.includes(record.sourceText)) return 'SOURCE_TEXT_NOT_FOUND';
  }
  const expected = parseAppointmentSource(originalHtml, result.source.sourceUrl, result.source.retrievedAt);
  if (!isDeepStrictEqual(result, expected)) return 'SOURCE_DERIVATION_MISMATCH';
  return null;
}
