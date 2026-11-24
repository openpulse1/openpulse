import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { COMMISSION_CATALOGUE, COMMISSION_ORIGIN, GAZETTE_ORIGIN, publisherFetch, publisherUrl } from './http';

export type OfficialSource = 'govza-notices' | 'madlanga-media';
export interface OfficialRecord {
  source_key: OfficialSource;
  native_id: string;
  metadata: { title: string; source_url: string; listing_url: string; publication_date: string | null;
    date_basis: 'publisher_index' | 'unknown'; file_path?: string; external_url?: string; gazette_number?: string };
  metadata_sha256: string;
}

export function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function record(source: OfficialSource, nativeId: string, metadata: OfficialRecord['metadata']): OfficialRecord {
  return { source_key: source, native_id: nativeId, metadata, metadata_sha256: sha256(JSON.stringify(metadata)) };
}

function publicationDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toISOString().slice(0, 10) !== date) {
    throw new Error('OFFICIAL_PUBLICATION_DATE_INVALID');
  }
  return date;
}

export function parseGazetteIndex(html: string): OfficialRecord[] {
  const $ = cheerio.load(html);
  const records: OfficialRecord[] = [];
  $('table tbody tr').each((_i, row) => {
    const anchor = $(row).find('.gazettetitle a').first();
    const href = anchor.attr('href');
    if (!href) throw new Error('GAZETTE_INDEX_ROW_INVALID');
    const url = publisherUrl(new URL(href, GAZETTE_ORIGIN).toString());
    if (url.origin !== GAZETTE_ORIGIN || !url.pathname.startsWith('/documents/notices/')) {
      throw new Error('GAZETTE_INDEX_URL_INVALID');
    }
    const date = publicationDate($(row).find('td.views-field-field-gcisdoc-document-date time').attr('datetime'));
    records.push(record('govza-notices', url.pathname, {
      title: anchor.text().trim(), source_url: url.href, listing_url: `${GAZETTE_ORIGIN}/documents/notices`,
      publication_date: date, date_basis: date ? 'publisher_index' : 'unknown',
      gazette_number: $(row).find('.gazette-result').first().text().trim(),
    }));
  });
  if (!records.length) throw new Error('GAZETTE_INDEX_EMPTY');
  return records;
}

export function parseGazettePdfLinks(html: string): string[] {
  const $ = cheerio.load(html);
  const links = new Set<string>();
  $('a[href]').each((_i, element) => {
    const href = $(element).attr('href')!;
    if (!/\.pdf(?:$|[?#])/i.test(href)) return;
    const url = publisherUrl(new URL(href, GAZETTE_ORIGIN).toString());
    if (url.origin !== GAZETTE_ORIGIN || !url.pathname.startsWith('/sites/default/files/')) {
      throw new Error('GAZETTE_PDF_URL_INVALID');
    }
    url.hash = ''; links.add(url.href);
  });
  if (!links.size || links.size > 10) throw new Error('GAZETTE_PDF_LINKS_INVALID');
  return [...links];
}

export function parseCommissionCatalogue(value: unknown): OfficialRecord[] {
  if (!Array.isArray(value) || !value.length || value.length > 100) throw new Error('COMMISSION_CATALOGUE_INVALID');
  return value.map((row: Record<string, unknown>) => {
    if (!row || typeof row.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(row.id) || typeof row.title !== 'string' ||
        !['media_statement', 'media', 'statement'].includes(String(row.category))) throw new Error('COMMISSION_ROW_INVALID');
    const date = publicationDate(typeof row.document_date === 'string' ? row.document_date : null);
    const metadata: OfficialRecord['metadata'] = {
      title: row.title, source_url: `${COMMISSION_ORIGIN}/media`, listing_url: `${COMMISSION_ORIGIN}/media`,
      publication_date: date, date_basis: date ? 'publisher_index' : 'unknown',
    };
    if (typeof row.external_url === 'string' && row.external_url) {
      const url = publisherUrl(row.external_url);
      if (url.origin !== COMMISSION_ORIGIN && url.origin !== GAZETTE_ORIGIN) throw new Error('COMMISSION_FILE_HOST_INVALID');
      metadata.external_url = url.href;
    } else if (typeof row.file_path === 'string' && row.file_path && !row.file_path.split('/').some(part => part === '..')) {
      metadata.file_path = row.file_path;
    } else throw new Error('COMMISSION_FILE_REFERENCE_MISSING');
    return record('madlanga-media', row.id, metadata);
  });
}

// publisherFetch maps non-200 responses, including 5xx, to OFFICIAL_HTTP_FAILED.
async function discoveryFetch(url: string, deadline: number, options?: { apiKey: string }): Promise<Buffer> {
  try {
    return await publisherFetch(url, deadline, options);
  } catch (error) {
    if (!(error instanceof Error) || !['OFFICIAL_TIMEOUT', 'OFFICIAL_HTTP_FAILED'].includes(error.message)
      || deadline - Date.now() < 60_000) throw error;
    return publisherFetch(url, deadline, options);
  }
}

export async function commissionPublicKey(deadline: number): Promise<string> {
  const html = (await discoveryFetch(`${COMMISSION_ORIGIN}/media`, deadline)).toString('utf8');
  const $ = cheerio.load(html);
  const src = $('script[type="module"][src]').first().attr('src');
  if (!src || !/^\/assets\/index-[A-Za-z0-9_-]+\.js$/.test(src)) throw new Error('COMMISSION_BROWSER_BUNDLE_MISSING');
  const bundle = (await discoveryFetch(`${COMMISSION_ORIGIN}${src}`, deadline)).toString('utf8');
  if (!bundle.includes(COMMISSION_CATALOGUE)) throw new Error('COMMISSION_CATALOGUE_CHANGED');
  const keys = [...new Set(bundle.match(/sb_publishable_[A-Za-z0-9_-]+/g))];
  if (keys.length !== 1) throw new Error('COMMISSION_PUBLIC_KEY_MISSING');
  return keys[0];
}

export async function discoverOfficial(source: OfficialSource, deadline: number): Promise<{ records: OfficialRecord[]; publicKey?: string }> {
  if (source === 'govza-notices') {
    const pages: OfficialRecord[] = [];
    for (let page = 0; page < 3; page++) {
      pages.push(...parseGazetteIndex((await discoveryFetch(`${GAZETTE_ORIGIN}/documents/notices?page=${page}`, deadline)).toString('utf8')));
    }
    return { records: [...new Map(pages.map(row => [row.native_id, row])).values()] };
  }
  const publicKey = await commissionPublicKey(deadline);
  const fields = 'id,title,category,document_date,external_url,file_path';
  const base = `${COMMISSION_CATALOGUE}/rest/v1/documents?select=${fields}&category=in.(media_statement,media,statement)`;
  const dated = JSON.parse((await discoveryFetch(`${base}&document_date=not.is.null&order=document_date.desc&limit=50`, deadline, { apiKey: publicKey })).toString('utf8'));
  const undated = JSON.parse((await discoveryFetch(`${base}&document_date=is.null&order=created_at.desc&limit=50`, deadline, { apiKey: publicKey })).toString('utf8'));
  return { records: parseCommissionCatalogue([...dated, ...undated]), publicKey };
}

export function commissionDownloadUrl(value: unknown, filePath: string): string {
  if (typeof value !== 'string' || !value.startsWith('/object/sign/documents/')) throw new Error('COMMISSION_DOWNLOAD_INVALID');
  const url = publisherUrl(`${COMMISSION_CATALOGUE}/storage/v1${value}`);
  const prefix = '/storage/v1/object/sign/documents/';
  if (url.origin !== COMMISSION_CATALOGUE || !url.pathname.startsWith(prefix) ||
      decodeURIComponent(url.pathname.slice(prefix.length)) !== filePath || !url.searchParams.get('token')) {
    throw new Error('COMMISSION_DOWNLOAD_INVALID');
  }
  return url.href;
}

export function commissionSigningUrl(filePath: string): string {
  const url = new URL(COMMISSION_CATALOGUE);
  // Match the public viewer's path encoding, including literal commas in file names.
  url.pathname = `/storage/v1/object/sign/documents/${filePath}`;
  return publisherUrl(url.href).href;
}

export async function officialDownloads(row: OfficialRecord, deadline: number, publicKey?: string): Promise<{ download: string; reference: string }[]> {
  if (row.source_key === 'govza-notices') {
    const html = (await publisherFetch(row.metadata.source_url, deadline)).toString('utf8');
    return parseGazettePdfLinks(html).map(url => ({ download: url, reference: url }));
  }
  // The commission also publishes recordings in its media catalogue.
  // Apply the PDF collector's scope to both newly observed and existing rows.
  const file = row.metadata.file_path ?? row.metadata.external_url ?? '';
  if (/\.(?:mp4|m4a)(?:$|[?#])/i.test(file)) return [];
  if (row.metadata.external_url) return [{ download: row.metadata.external_url, reference: row.metadata.external_url }];
  if (!publicKey || !row.metadata.file_path) throw new Error('COMMISSION_FILE_REFERENCE_MISSING');
  const signed = JSON.parse((await publisherFetch(commissionSigningUrl(row.metadata.file_path), deadline,
    { apiKey: publicKey, jsonBody: { expiresIn: 3600 } })).toString('utf8')) as { signedURL?: unknown };
  const download = commissionDownloadUrl(signed.signedURL, row.metadata.file_path);
  return [{ download, reference: `documents/${row.metadata.file_path}` }];
}
