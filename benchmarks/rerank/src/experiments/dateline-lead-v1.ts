import type { classifyGeoFocus, GeoFocus } from '@/lib/ai/agent-context';
import { tagProvinces } from '@/lib/geo/tagger';
import type { FrozenPool } from '../pools';

// VARIANT dateline-lead-v1 — isolated, offline, benchmark-only. Not active anywhere.
// See experiments/dateline-lead-v1/VARIANT.md.
//
// CHANGED. A place named only in a recognised dateline no longer counts as a lead
// mention when geographic focus is classified. Nothing else changes:
//   - the lead is built exactly as classifyGeoFocus builds it (title, a space,
//     the first 400 cleaned characters of summary or else content), and the
//     400-character cut happens BEFORE any dateline handling;
//   - a recognised dateline's place is blanked with spaces of equal length inside
//     that cut, so no later text can enter the window and no offset moves;
//   - the title is never altered, and a place mentioned anywhere else in the lead
//     still counts;
//   - the gazetteer (tagProvinces), stored rows, upstream province tags, ranking,
//     provenance and budgets are untouched.
//
// SUPPORTED FORMAT (the only one):
//   BYLINE_TIMESTAMP SP CAPTION? PLACE SP DASH SP NEXT
//   BYLINE_TIMESTAMP  d{1,2}/d{1,2}/d{4} SP DASH SP d{1,2}:d{2}
//   CAPTION           0–200 characters containing no other dateline shape
//   PLACE             1–3 upper-case words (at least 3 letters in all), maximal; WORD = [A-Z][A-Z'’]*(-[A-Z][A-Z'’]*)*, not followed by a lower-case letter
//   DASH              hyphen-minus, en dash or em dash, with exactly one space either side
//   NEXT              an upper-case letter, a digit or an opening quotation mark
// The whole match must lie inside the 400-character body. Every other shape —
// no byline timestamp (including a place at the start of the body), a caption
// over 200 characters, a second dateline, a longer upper-case run, other
// separators, mixed case, or a run cut by the window — is left unchanged and
// reported as ambiguous.

export const VARIANT_ID = 'dateline-lead-v1';
/** Mirrors GEO_LEAD_CHARS in lib/ai/agent-context.ts, which is not exported; a test proves the replica equals production. */
export const LEAD_BODY_CHARS = 400;
export const MAX_CAPTION_CHARS = 200;
const MAX_PLACE_WORDS = 3;

type Article = Parameters<typeof classifyGeoFocus>[0];

export type RecognisedDateline = { place: string; start: number; end: number; dash: string; caption_chars: number; place_has_gazetteer_alias: boolean };
export type AmbiguousReason = 'no_byline_anchor' | 'caption_too_long' | 'not_first_after_byline' | 'run_too_long' | 'unsupported_separator' | 'mixed_case_after_byline' | 'cut_by_window';
export type AmbiguousShape = { reason: AmbiguousReason; start: number; text: string; has_gazetteer_alias: boolean };
export type DatelineFindings = { recognised: RecognisedDateline | null; ambiguous: AmbiguousShape[] };

const WORD = String.raw`[A-Z][A-Z'’]*(?:-[A-Z][A-Z'’]*)*(?![a-z])`;
const DASH = '[-–—]';
const NEXT = `[A-Z0-9"“‘']`;
const TIMESTAMP = new RegExp(String.raw`\b\d{1,2}/\d{1,2}/\d{4} ${DASH} \d{1,2}:\d{2}`, 'g');
/** An upper-case word run of any length, followed by SP DASH SP NEXT; length is checked afterwards. */
const SHAPE = new RegExp(String.raw`(?<![A-Za-z0-9'’-])(${WORD}(?: ${WORD})*) (${DASH}) (?=${NEXT})`, 'g');
const UPPER_RUN_AT = new RegExp(String.raw`^${WORD}(?: ${WORD})*`);
const MIXED_RUN_THEN_DASH = new RegExp(String.raw`^[A-Z][a-z]+(?: [A-Z][a-z]+){0,2} ${DASH} ${NEXT}`);

/** Production's cleanStoredText (module-private in lib/ai/agent-context.ts), replicated exactly; proven equal by test. */
function cleanStoredText(value: unknown, maxChars: number): string {
  if (typeof value !== 'string') return '';
  return value
    .slice(0, maxChars * 8)
    .replace(/<[^<>]{0,2000}>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/[^\S\n]+|\n+/g, ' ')
    .trim();
}

/** The classifier input exactly as classifyGeoFocus builds it: lead = `${title} ${body}`. */
export function leadParts(article: Article): { title: string; body: string } {
  const body = (cleanStoredText(article.summary, LEAD_BODY_CHARS) || cleanStoredText(article.content, LEAD_BODY_CHARS)).slice(0, LEAD_BODY_CHARS);
  return { title: article.title ?? '', body };
}

const hasAlias = (text: string) => tagProvinces(text).length > 0;
const letters = (text: string) => text.replace(/[^A-Z]/g, '').length;

function shapesIn(body: string) {
  return [...body.matchAll(SHAPE)]
    .map((m) => ({ start: m.index, run: m[1]!, dash: m[2]!, end: m.index + m[1]!.length }))
    .filter((s) => letters(s.run) >= 3);
}

/** Separators and cases the grammar does not support, immediately after a byline timestamp. */
function unsupportedAfterByline(body: string, from: number): AmbiguousShape | null {
  const rest = body.slice(from);
  const run = UPPER_RUN_AT.exec(rest)?.[0];
  if (run && letters(run) >= 3) {
    const after = rest.slice(run.length);
    if (after.length < 4) return body.length >= LEAD_BODY_CHARS ? { reason: 'cut_by_window', start: from, text: rest, has_gazetteer_alias: hasAlias(run) } : null;
    if (!new RegExp(`^ ${DASH} ${NEXT}`).test(after)) {
      const separator = /^(?:[-–—]|\s[-–—]{2}|\s[-–—][^ ]|,|:|\s\()/.test(after);
      return separator ? { reason: 'unsupported_separator', start: from, text: rest.slice(0, run.length + 4), has_gazetteer_alias: hasAlias(run) } : null;
    }
    return null;
  }
  const mixed = MIXED_RUN_THEN_DASH.exec(rest)?.[0];
  return mixed ? { reason: 'mixed_case_after_byline', start: from, text: mixed, has_gazetteer_alias: hasAlias(mixed) } : null;
}

/** Datelines in a classifier body, under the single supported format. */
export function findDatelines(body: string): DatelineFindings {
  const stamps = [...body.matchAll(TIMESTAMP)].map((m) => m.index + m[0].length);
  const ambiguous: AmbiguousShape[] = [];
  let recognised: RecognisedDateline | null = null;
  const shapes = shapesIn(body);
  for (const shape of shapes) {
    const text = body.slice(shape.start, shape.end + 3);
    const alias = hasAlias(shape.run);
    const stampEnd = stamps.filter((s) => s < shape.start).at(-1);
    let reason: AmbiguousReason | null = null;
    if (stampEnd === undefined) reason = 'no_byline_anchor';
    else if (shape.start - (stampEnd + 1) > MAX_CAPTION_CHARS) reason = 'caption_too_long';
    else if (recognised || shapes.some((o) => o.start > stampEnd && o.start < shape.start)) reason = 'not_first_after_byline';
    else if (shape.run.split(' ').length > MAX_PLACE_WORDS) reason = 'run_too_long';
    if (reason) {
      ambiguous.push({ reason, start: shape.start, text, has_gazetteer_alias: alias });
      continue;
    }
    recognised = { place: shape.run, start: shape.start, end: shape.end, dash: shape.dash, caption_chars: shape.start - (stampEnd! + 1), place_has_gazetteer_alias: alias };
  }
  for (const stampEnd of stamps) {
    if (shapes.some((s) => s.start === stampEnd + 1)) continue;
    const odd = unsupportedAfterByline(body, stampEnd + 1);
    if (odd) ambiguous.push(odd);
  }
  return { recognised, ambiguous: ambiguous.sort((a, b) => a.start - b.start) };
}

function focusFrom(leadProvinces: string[], queried: string[], tagged: boolean): GeoFocus {
  const queriedInLead = leadProvinces.some((p) => queried.includes(p));
  const othersInLead = leadProvinces.some((p) => !queried.includes(p));
  if (queriedInLead) return othersInLead ? 'shared' : 'primary';
  return tagged ? 'incidental' : 'none';
}

export type DatelineLeadResult = {
  focus: GeoFocus; baseline_focus: GeoFocus; lead_provinces_before: string[]; lead_provinces_after: string[]; findings: DatelineFindings;
};

/** Geographic focus under dateline-lead-v1, with the unmodified classification alongside for comparison. */
export function datelineLeadFocus(article: Article, queriedProvinces: string[]): DatelineLeadResult {
  const { title, body } = leadParts(article);
  const findings = findDatelines(body);
  const masked = findings.recognised
    ? body.slice(0, findings.recognised.start) + ' '.repeat(findings.recognised.place.length) + body.slice(findings.recognised.end)
    : body;
  const before = tagProvinces(`${title} ${body}`);
  const after = tagProvinces(`${title} ${masked}`);
  if (queriedProvinces.length === 0) return { focus: 'none', baseline_focus: 'none', lead_provinces_before: before, lead_provinces_after: after, findings };
  const tags = Array.isArray(article.province_tags) ? article.province_tags as string[] : [];
  const tagged = tags.some((t) => queriedProvinces.includes(t));
  return { focus: focusFrom(after, queriedProvinces, tagged), baseline_focus: focusFrom(before, queriedProvinces, tagged), lead_provinces_before: before, lead_provinces_after: after, findings };
}

export type PoolChange = { index: number; id: string; from: GeoFocus; to: GeoFocus; result: DatelineLeadResult };

/** A copy of a frozen pool with every candidate's geo_focus recomputed under the variant. Rows, entries and order are shared, not copied. */
export function withDatelineVariant(pool: FrozenPool): { pool: FrozenPool; changes: PoolChange[] } {
  const queried = tagProvinces(pool.question);
  const changes: PoolChange[] = [];
  const candidates = pool.candidates.map((x, index) => {
    const result = datelineLeadFocus(x.row, queried);
    if (result.focus === x.geo_focus) return x;
    changes.push({ index, id: x.id, from: x.geo_focus, to: result.focus, result });
    return { ...x, geo_focus: result.focus };
  });
  return { pool: { ...pool, candidates }, changes };
}
