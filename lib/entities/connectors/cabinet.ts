import { load } from 'cheerio';
import { z } from 'zod';
import { sha256 } from '../discovery';
import type { AppointmentRecord } from './official-appointments';
import type { ParliamentDirectoryMember } from './parliament';
import { parliamentNameKey, type reconcileParliamentRoster } from './parliament-roster';

export const CABINET_DIRECTORY_URL = 'https://www.gov.za/about-government/contact-directory/profile';

export class CabinetDirectoryError extends Error {
  constructor(readonly code: 'INVALID_CABINET_CAPTURE' | 'CABINET_LAYOUT_CHANGED') {
    super(code);
    this.name = 'CabinetDirectoryError';
  }
}

const sections = ['President', 'Deputy President', 'Ministers', 'Deputy Ministers', 'Premiers'];
const offices = ['president', 'deputy_president', 'minister', 'deputy_minister'] as const;
type Office = (typeof offices)[number];
type DirectoryIssue = 'PORTFOLIO_MISSING' | 'OFFICE_CONFLICT';
const day = z.string().date();
const tidy = (text: string) => text.replace(/\s+/gu, ' ').trim();

function changed(): never {
  throw new CabinetDirectoryError('CABINET_LAYOUT_CHANGED');
}

function parseName(sourceName: string) {
  const parts = sourceName.split(',').map(tidy);
  if (parts.length !== 3 || !parts[0] || !parts[1] || !/^(?:Mr|Ms|Mrs|Dr|Prof|Adv|Hon)\.?$/u.test(parts[2])) changed();
  // The directory explicitly marks familiar names in double quotes.
  const given = tidy(parts[1].replace(/"[^"]+"/gu, ' '));
  if (!given || /["@\d]/u.test(given + parts[0])) changed();
  return `${given} ${parts[0]}`;
}

function parseOffice(listedOffice: Office, organisation: string) {
  if (listedOffice === 'president' || listedOffice === 'deputy_president') {
    if (organisation !== 'Presidency (The)') changed();
    return { office: listedOffice, portfolio: null, issue: null };
  }
  if (!organisation) {
    return { office: null, portfolio: null, issue: 'PORTFOLIO_MISSING' as DirectoryIssue };
  }
  if (organisation === 'Presidency (The)' && listedOffice === 'minister') {
    return { office: listedOffice, portfolio: 'Presidency (The)', issue: null };
  }
  const [label, marker = '', ...extra] = organisation.split('[');
  const ministry = /^\s*(Deputy )?Ministry(?: of)?\s*\]$/u.exec(marker);
  const portfolio = tidy(label.trim().replace(/:\s*\d+$/u, ''));
  if (!ministry || extra.length || !portfolio) changed();
  const expectedOffice = ministry[1] ? 'deputy_minister' : 'minister';
  if (expectedOffice !== listedOffice) {
    return { office: null, portfolio, issue: 'OFFICE_CONFLICT' as DirectoryIssue };
  }
  return { office: listedOffice, portfolio, issue: null };
}

/** Parse only the official leadership grid. Do not read linked biographies or infer term dates. */
export function parseCabinetDirectory(raw: string, sourceUrl: string, retrievedAt: string) {
  if (sourceUrl !== CABINET_DIRECTORY_URL || Buffer.byteLength(raw) > 2_000_000
      || !z.string().datetime({ offset: true }).safeParse(retrievedAt).success) {
    throw new CabinetDirectoryError('INVALID_CABINET_CAPTURE');
  }
  const $ = load(raw);
  const block = $('main .government-leaders');
  const headings = block.children('h3').toArray();
  if (block.length !== 1 || tidy($('main h2').text()) !== 'Government Leaders'
      || headings.length !== sections.length || headings.some((node, i) => tidy($(node).text()) !== sections[i])) changed();

  const records = offices.flatMap((listedOffice, i) => {
    const grid = $(headings[i]).next('div.views-view-grid');
    const entries = grid.children('.views-row').children('.views-col').toArray();
    if (grid.length !== 1 || !entries.length || entries.length !== grid.find('.views-col').length
        || (i < 2 && entries.length !== 1)) changed();
    return entries.map(node => {
      const cell = $(node);
      const title = cell.children('.views-field-title').children('.field-content').children('a');
      const organisation = cell.children('.views-field-field-organisation').children('.field-content');
      const path = title.attr('href');
      if (title.length !== 1 || organisation.length !== 1 || !path
          || !/^\/about-government\/contact-directory\/(?:[a-z0-9-]+\/)?[a-z0-9-]+$/u.test(path)) changed();
      const sourceName = tidy(title.text());
      const organisationText = tidy(organisation.text());
      // This captured layout has no term-date fields. A newly introduced date
      // label or element needs review before it becomes tenure evidence.
      if (cell.find('time, [datetime], [class*="-date"], [class*="start-date"], [class*="end-date"]').length) changed();
      return {
        name: parseName(sourceName), sourceName, listedOffice, organisationText,
        ...parseOffice(listedOffice, organisationText), profileUrl: new URL(path, sourceUrl).href,
        effectiveDate: null, departureDate: null,
      };
    });
  });
  return { sourceUrl, sourceSha256: sha256(raw), retrievedAt, records };
}

type Reconciliation = ReturnType<typeof reconcileParliamentRoster>;
export type CabinetDirectory = ReturnType<typeof parseCabinetDirectory>;

/** Crosswalk source names to official IDs, preserving one ID through portfolio changes. */
export function linkCabinetToParliament(
  records: CabinetDirectory['records'],
  directory: ParliamentDirectoryMember[],
  reconciliation: Reconciliation,
) {
  const exact = Map.groupBy(directory, member => parliamentNameKey(member.full_name));
  const reviews = Map.groupBy(reconciliation.matched.filter(entry => entry.matchType === 'reviewed'),
    entry => parliamentNameKey(entry.roster.name));
  return records.map(record => {
    const key = parliamentNameKey(record.name);
    const exactIds = (exact.get(key) ?? []).map(member => String(member.id));
    const reviewedIds = (reviews.get(key) ?? []).map(entry => entry.directory.authorityId);
    const candidates = [...new Set([...exactIds, ...reviewedIds])];
    if (candidates.length !== 1) {
      const gap = candidates.length ? 'AMBIGUOUS_NAME' : 'NO_EXACT_OR_REVIEWED_NAME';
      return { ...record, parliamentAuthorityId: null, matchType: null, gap, candidates };
    }
    const matchType = exactIds.length ? 'exact' : 'reviewed';
    return { ...record, parliamentAuthorityId: candidates[0], matchType, gap: null, candidates };
  });
}

interface OfficeQuery {
  date?: string;
  office: Exclude<Office, 'president'>;
  surname?: string;
  portfolio?: string;
  acting?: boolean;
}

/** Resolve only through a unique, explicitly supported office interval. */
export function resolveDatedCabinetOffice(records: readonly AppointmentRecord[], query: OfficeQuery): AppointmentRecord | null {
  const { date } = query;
  if (!day.safeParse(date).success || !date) return null;
  const candidates = records.filter(record => {
    if (record.positionType !== query.office || !record.effectiveDate || !record.departureDate
        || !record.effectiveDateEvidence?.trim() || !record.departureDateEvidence?.trim()
        || !day.safeParse(record.effectiveDate).success || !day.safeParse(record.departureDate).success
        || date <= record.effectiveDate || date >= record.departureDate) return false;
    if (query.surname && parliamentNameKey(record.personName.split(/\s+/u).at(-1) ?? '') !== parliamentNameKey(query.surname)) return false;
    if (query.office === 'deputy_president') return record.position === 'Deputy President' && !query.portfolio && !query.acting;
    const position = /^(Acting )?(Deputy )?Minister of (.+)$/u.exec(record.position);
    return position !== null && Boolean(position[2]) === (query.office === 'deputy_minister')
      && (query.acting === undefined || Boolean(position[1]) === query.acting)
      && (!query.portfolio || parliamentNameKey(position[3]) === parliamentNameKey(query.portfolio));
  });
  return candidates.length === 1 ? candidates[0] : null;
}
