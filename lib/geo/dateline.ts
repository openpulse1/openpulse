/**
 * Newsroom datelines in an article lead.
 *
 * A dateline ("JOHANNESBURG - ...") says where copy was filed, not where the
 * reported event happened. The province gazetteer is role-blind, so a place
 * named only in a dateline used to make a story about somewhere else read as
 * local reporting. This module recognises one dateline format, deliberately
 * narrowly, so the geographic classifier can stop counting it.
 *
 * SUPPORTED FORMAT (the only one):
 *   BYLINE_TIMESTAMP SP CAPTION? PLACE SP DASH SP NEXT
 *   BYLINE_TIMESTAMP  d{1,2}/d{1,2}/d{4} SP DASH SP d{1,2}:d{2}
 *   CAPTION           up to 200 characters containing no other dateline shape
 *   PLACE             1-3 upper-case words, at least 3 letters in all, forming a
 *                     maximal upper-case run; a word may carry an apostrophe or an
 *                     internal hyphen and is not followed by a lower-case letter
 *   DASH              hyphen-minus, en dash or em dash
 *   SP                exactly one space
 *   NEXT              an upper-case letter, a digit or an opening quotation mark
 *
 * The byline timestamp is required: an upper-case word and a dash at the start
 * of copy can equally be a kicker, a label or an acronym, and the timestamp is
 * the structural evidence that it is a dateline. Everything else is left alone:
 * no timestamp (including a place at the very start of the text), a caption
 * over 200 characters, a second dateline, a run of more than three words, other
 * separators, mixed case, or a dateline whose next character is not in the text.
 *
 * Pure, dependency-free and publisher-agnostic. It never widens the text it is
 * given, so a caller that cuts a window first keeps exactly that window.
 */

const MAX_CAPTION_CHARS = 200;
const MAX_PLACE_WORDS = 3;
const MIN_PLACE_LETTERS = 3;

const WORD = String.raw`[A-Z][A-Z'’]*(?:-[A-Z][A-Z'’]*)*(?![a-z])`;
const BYLINE_TIMESTAMP = new RegExp(String.raw`\b\d{1,2}/\d{1,2}/\d{4} [-–—] \d{1,2}:\d{2}`, 'g');
/** An upper-case word run of any length, then SP DASH SP and a NEXT character. Length is checked afterwards. */
const DATELINE_SHAPE = new RegExp(String.raw`(?<![A-Za-z0-9'’-])(${WORD}(?: ${WORD})*) [-–—] (?=[A-Z0-9"“‘'])`, 'g');

export type LeadingDateline = { place: string; start: number; end: number };

/** The recognised dateline in `text`, or null. Positions are offsets into `text`; `end` is exclusive and covers the place only. */
export function findLeadingDateline(text: string): LeadingDateline | null {
  if (!text) return null;
  const stampEnds = [...text.matchAll(BYLINE_TIMESTAMP)].map((m) => m.index + m[0].length);
  if (stampEnds.length === 0) return null;
  const shapes = [...text.matchAll(DATELINE_SHAPE)]
    .map((m) => ({ place: m[1]!, start: m.index, end: m.index + m[1]!.length }))
    .filter((s) => s.place.replace(/[^A-Z]/g, '').length >= MIN_PLACE_LETTERS);
  for (const shape of shapes) {
    const stampEnd = stampEnds.filter((end) => end < shape.start).at(-1);
    if (stampEnd === undefined) continue;
    if (shape.start - (stampEnd + 1) > MAX_CAPTION_CHARS) continue;
    // Only the first dateline shape after its timestamp can be the dateline.
    if (shapes.some((other) => other.start > stampEnd && other.start < shape.start)) continue;
    if (shape.place.split(' ').length > MAX_PLACE_WORDS) continue;
    return shape;
  }
  return null;
}

/**
 * `text` with a recognised dateline's place replaced by spaces of the same
 * length. Nothing else changes: no character moves, and a place named again
 * anywhere else in the text still reads as a place.
 */
export function blankLeadingDateline(text: string): string {
  const dateline = findLeadingDateline(text);
  if (!dateline) return text;
  return text.slice(0, dateline.start) + ' '.repeat(dateline.end - dateline.start) + text.slice(dateline.end);
}
