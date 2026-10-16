import { load } from 'cheerio';
import { z } from 'zod';
import { sha256, stableJson } from '../discovery';

export const PARTY_DIRECTORY_URL = 'https://www.parliament.gov.za/political-party-list';
const REGISTER_ID = 'za-parliament-party-websites';
export interface PartyDirectoryEntry {
  name: string; aliases: string[]; website: string | null; authorityId: string | null;
  identityKey: string | null; state: 'supported' | 'deferred'; reason: string;
  recordText: string; sourceUrl: string; sourceSha256: string; observedAt: string;
  /** Directory listing does not establish electoral registration or historical representation. */
  category: 'political_party';
}
function websiteHost(value: string): string | null {
  try {
    const url = new URL(value.startsWith('http') ? value : 'https://' + value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port || url.search || url.hash) return null;
    return url.hostname.toLowerCase().replace(/^www\./, '');
  } catch { return null; }
}

/** Parse only the official directory table; inconsistent source links are deferred. */
export function parseParliamentParties(raw: string, receipt: { sourceUrl: string; sourceSha256: string; retrievedAt: string }, now = Date.now()) {
  if (receipt.sourceUrl !== PARTY_DIRECTORY_URL || Buffer.byteLength(raw) > 2_000_000 || sha256(raw) !== receipt.sourceSha256
    || !z.iso.datetime({ offset: true }).safeParse(receipt.retrievedAt).success
    || !Number.isFinite(now) || Date.parse(receipt.retrievedAt) > now
    || now - Date.parse(receipt.retrievedAt) >= 7 * 86400000) throw new Error('PARTY_DIRECTORY_SOURCE_INVALID');
  const $ = load(raw);
  const table = $('.page-content > table').filter((_, element) => $(element).find('thead').text().includes('Political parties currently in Parliament'));
  if ($('h1').text().trim() !== 'Political Party List' || table.length !== 1) throw new Error('PARTY_DIRECTORY_LAYOUT_CHANGED');
  const rows = table.find('tbody > tr');
  if (!rows.length || rows.length > 100) throw new Error('PARTY_DIRECTORY_COUNT_INVALID');
  const entries: PartyDirectoryEntry[] = rows.toArray().map(element => {
    const cells = $(element).children('td');
    if (cells.length !== 2) throw new Error('PARTY_DIRECTORY_ROW_INVALID');
    const label = cells.eq(0).text().replace(/\s+/gu, ' ').trim();
    const opening = label.lastIndexOf('(');
    const hasAlias = opening > 0 && label.endsWith(')') && !label.slice(opening + 1, -1).includes(')');
    const name = hasAlias ? label.slice(0, opening).trim() : label;
    const aliases = hasAlias ? [label.slice(opening + 1, -1).trim()].filter(Boolean) : [];
    if (!name || name.length > 256) throw new Error('PARTY_DIRECTORY_NAME_INVALID');
    const links = cells.eq(1).find('a').toArray().filter(link => $(link).text().trim());
    const href = links.length === 1 ? $(links[0]).attr('href') ?? '' : '';
    const host = websiteHost(href);
    const displayed = links.length === 1 ? websiteHost($(links[0]).text().trim()) : null;
    const supported = host !== null && host === displayed;
    const authorityId = supported ? 'website:' + host : null;
    return { name, aliases, website: supported ? href : null,
      authorityId, identityKey: authorityId ? sha256(stableJson([REGISTER_ID, authorityId])) : null,
      state: supported ? 'supported' : 'deferred', reason: supported ? 'official_directory_website' : 'inconsistent_website_evidence',
      recordText: $.html(element), sourceUrl: receipt.sourceUrl, sourceSha256: receipt.sourceSha256,
      observedAt: receipt.retrievedAt, category: 'political_party' };
  });
  for (const entry of entries) {
    if (entries.some(other => other !== entry && ((entry.identityKey && other.identityKey === entry.identityKey) || other.name === entry.name))) {
      entry.state = 'deferred'; entry.reason = 'ambiguous_directory_identity';
    }
  }
  return { registerId: REGISTER_ID, publicationEligible: false as const, entries };
}
