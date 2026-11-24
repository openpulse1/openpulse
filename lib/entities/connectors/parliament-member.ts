import { load } from 'cheerio';
import { z } from 'zod';
import { sha256 } from '../discovery';
import { PARLIAMENT_POLICY, type ParliamentDirectoryMember } from './parliament';
import { parliamentHouse, parliamentNameKey } from './parliament-roster';

export class ParliamentMemberPageError extends Error {
  constructor(readonly code: 'INVALID_MEMBER_CAPTURE' | 'MEMBER_LAYOUT_CHANGED' | 'MEMBER_IDENTITY_MISMATCH') {
    super(code);
    this.name = 'ParliamentMemberPageError';
  }
}

const tidy = (text: string) => text.replace(/\s+/gu, ' ').trim();
const fields = ['Party:', 'Province:', 'Constituency:', 'List:', 'Date sworn in:', 'Term start:', 'Term end:'] as const;
type Field = (typeof fields)[number];
const committeeHeader = 'Member of the following committees';

function layoutChanged(): never {
  throw new ParliamentMemberPageError('MEMBER_LAYOUT_CHANGED');
}

function statedDate(text: string | undefined): string | null {
  if (text === undefined) return null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(text);
  const long = /^(\d{1,2}) ([A-Za-z]+) (\d{4})$/u.exec(text);
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [year, month, day] = iso ? iso.slice(1).map(Number)
    : long ? [Number(long[3]), months.indexOf(long[2]) + 1, Number(long[1])] : layoutChanged();
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) layoutChanged();
  return text;
}

/** Parse retained official HTML without loading links, media or contact sections. */
export function parseParliamentMemberPage(
  raw: string, sourceUrl: string, retrievedAt: string, expected: Pick<ParliamentDirectoryMember, 'id' | 'full_name'>,
) {
  const authorityId = /^\/person-details\/([1-9]\d*)$/u.exec(sourceUrl.slice(PARLIAMENT_POLICY.origin.length))?.[1];
  if (!authorityId || !sourceUrl.startsWith(PARLIAMENT_POLICY.origin + '/') || Buffer.byteLength(raw) > 2_000_000
      || !z.string().datetime({ offset: true }).safeParse(retrievedAt).success) {
    throw new ParliamentMemberPageError('INVALID_MEMBER_CAPTURE');
  }
  const $ = load(raw);
  const details = $('#member-details');
  const info = details.find('.member-info');
  const heading = info.children('h2');
  const houseLabel = info.children('span.label');
  const sourceName = tidy(heading.text());
  const name = sourceName.replace(/^(?:Mr|Ms|Mrs|Dr|Prof|Adv|Hon)\.? /u, '');
  const house = parliamentHouse.safeParse(tidy(houseLabel.text()));
  if (details.length !== 1 || info.length !== 1 || heading.length !== 1 || houseLabel.length !== 1
      || !house.success || !houseLabel.hasClass(house.data) || name.length < 3 || name.length > 256) layoutChanged();

  if (authorityId !== String(expected.id) || parliamentNameKey(name) !== parliamentNameKey(expected.full_name)) {
    throw new ParliamentMemberPageError('MEMBER_IDENTITY_MISMATCH');
  }

  const labels = info.children('span.dark-gold');
  if (info.find('span.dark-gold').length !== labels.length) layoutChanged();
  const stated = new Map<Field, string>();
  for (const element of labels) {
    const label = tidy($(element).text()) as Field;
    const value = $(element).next('span.green');
    const text = tidy(value.text());
    if (!fields.includes(label) || stated.has(label) || value.length !== 1 || !text || text.length > 256) layoutChanged();
    stated.set(label, text);
  }
  const party = stated.get('Party:');
  if (!party) layoutChanged();

  const committeeTitles = details.find('h3').filter((_, node) => tidy($(node).text()) === committeeHeader);
  const links = details.find('a[href*="/committee-details/"]');
  if (committeeTitles.length > 1 || Boolean(committeeTitles.length) !== Boolean(links.length)
      || committeeTitles.length !== committeeTitles.filter((_, node) => $(node).parent().is(details)).length) layoutChanged();
  const committeeNodes = committeeTitles.nextUntil('h3').not('br');
  if (committeeNodes.length !== links.length || committeeNodes.toArray().some((node, i) => node !== links[i])) layoutChanged();
  const committees = links.toArray().map(node => {
    const text = tidy($(node).text());
    const href = $(node).attr('href');
    if (!text || text.length > 256 || !href || !/^\/committee-details\/[1-9]\d*$/u.test(href)) layoutChanged();
    return { name: text, url: PARLIAMENT_POLICY.origin + href };
  });

  if (new Set(committees.map(committee => committee.url)).size !== committees.length) layoutChanged();

  return {
    authorityId, name, sourceName, house: house.data, party,
    province: stated.get('Province:') ?? null,
    constituency: stated.get('Constituency:') ?? null,
    list: stated.get('List:') ?? null,
    committees,
    dates: {
      swornIn: statedDate(stated.get('Date sworn in:')),
      termStart: statedDate(stated.get('Term start:')),
      termEnd: statedDate(stated.get('Term end:')),
    },
    sourceUrl, sourceSha256: sha256(raw), retrievedAt,
  };
}
