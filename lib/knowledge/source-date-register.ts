import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { z } from 'zod';
import retained from './source-date-register.json';
import type { DateEvidence } from './source-date-evidence';

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const capture = z.object({
  sourceUrl: z.url(), finalUrl: z.url(), sourceSha256: digest,
  retrievedAt: z.iso.datetime({ offset: true }), raw: z.string().min(1).max(200_000),
}).strict();
const registerSchema = z.object({
  version: z.literal('reviewed-source-date-register-v1'),
  document: z.object({ sourceUrl: z.url(), originalSha256: digest, originalPages: z.literal(261),
    part: z.literal(4), volume: z.literal(1),
    receipt: z.object({ sourceUrl: z.url(), finalUrl: z.url(), sourceSha256: digest,
      retrievedAt: z.iso.datetime({ offset: true }), httpStatus: z.literal(200), bytes: z.number().int().positive().max(50_000_000) }).strict(),
  }).strict(),
  release: capture, catalog: capture,
}).strict();
const origin = 'https://www.thepresidency.gov.za';
const releasePath = '/presidency-receives-part-four-state-capture-commission-report';
const catalogPath = '/judicial-commission-inquiry-state-capture-report';
const filename = 'Judicial Commission of Inquiry into State Capture Report Part 4 IV Vol I.pdf';
const title = 'The Presidency receives Part Four of the State Capture Commission Report';
const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim();
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

/** Rebuild the proof from retained official bytes. URL patterns alone establish no date. */
export function verifySourceDateRegister(input: unknown) {
  const row = registerSchema.parse(input);
  for (const [source, path] of [[row.release, releasePath], [row.catalog, catalogPath]] as const) {
    if (source.sourceUrl !== origin + path || source.finalUrl !== source.sourceUrl || hash(source.raw) !== source.sourceSha256) {
      throw new Error('SOURCE_DATE_CAPTURE_MISMATCH');
    }
  }
  const documentUrl = new URL(row.document.sourceUrl);
  const receipt = row.document.receipt;
  if (documentUrl.origin !== origin || documentUrl.username || documentUrl.password || documentUrl.search || documentUrl.hash
    || decodeURIComponent(documentUrl.pathname.split('/').at(-1)!) !== filename
    || receipt.sourceUrl !== row.document.sourceUrl || receipt.finalUrl !== receipt.sourceUrl
    || receipt.sourceSha256 !== row.document.originalSha256) throw new Error('SOURCE_DATE_DOCUMENT_MISMATCH');
  const $ = load(row.release.raw);
  const article = $('article.node--type-article[about="' + releasePath + '"]');
  const dateField = article.find('.field--name-field-newsroom-date time');
  const bodyField = article.find('.field--name-body[property="schema:text"]');
  if (article.length !== 1 || article.find('h1').length !== 1 || normalize(article.find('h1').text()) !== title
    || dateField.length !== 1 || bodyField.length !== 1) throw new Error('SOURCE_DATE_RELEASE_LAYOUT_CHANGED');
  const date = /^Friday, (\d{1,2}) April (\d{4})$/.exec(normalize(dateField.text()));
  if (!date) throw new Error('SOURCE_DATE_RELEASE_DATE_UNSUPPORTED');
  const day = date[2] + '-04-' + date[1].padStart(2, '0');
  const parsedDay = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(parsedDay.getTime()) || parsedDay.toISOString().slice(0, 10) !== day || parsedDay.getUTCDay() !== 5
    || dateField.attr('datetime')?.slice(0, 10) !== day
    || [row.release, row.catalog].some(source => source.retrievedAt.slice(0, 10) < day)) throw new Error('SOURCE_DATE_RELEASE_DATE_MISMATCH');
  const body = bodyField.clone(); body.find('br').replaceWith('\n');
  const text = normalize(body.text());
  const available = 'The report is available on the Presidency website.';
  if (!text.includes('Part Four of the Report is comprised of four volumes')
    || !text.includes('Volume 1: - The attempted capture of the National Treasury')
    || !text.includes(available) || !text.includes('Issued by: The Presidency')) throw new Error('SOURCE_DATE_RELEASE_PROOF_REQUIRED');
  const index = load(row.catalog.raw);
  const links = index('a').toArray().filter(a => index(a).attr('href') === row.document.sourceUrl && normalize(index(a).text()) === filename);
  if (links.length !== 1) throw new Error('SOURCE_DATE_CATALOG_LINK_REQUIRED');
  // The CMS creation timestamp and its placeholder noon time are not report publication evidence.
  const evidence: DateEvidence = {
    source_url: row.release.sourceUrl, source_sha256: row.release.sourceSha256, hash_basis: 'release_capture',
    source_text: normalize(dateField.text()) + '\n' + text.slice(0, text.indexOf(available) + available.length),
    date_value: day, date_kind: 'publication_date', date_precision: 'day', physical_page: null, physical_page_end: null,
    metadata_field: 'article.field-newsroom-date + explicit availability statement',
  };
  return { sourceUrl: row.document.sourceUrl, originalSha256: row.document.originalSha256,
    originalPages: row.document.originalPages, publicationDate: day, evidence,
    catalogSourceUrl: row.catalog.sourceUrl, catalogSha256: row.catalog.sourceSha256 };
}

// Internal reviewed data, never a caller-supplied register. Parse once; return independent copies.
const retainedRegister = structuredClone(retained);
let publication: ReturnType<typeof verifySourceDateRegister> | undefined;
export function lookupReviewedSourceDate(sourceUrl: string, originalSha256: string) {
  publication ??= verifySourceDateRegister(retainedRegister);
  return sourceUrl === publication.sourceUrl && originalSha256 === publication.originalSha256 ? structuredClone(publication) : null;
}
