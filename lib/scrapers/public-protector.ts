import { load } from 'cheerio';
import { parsePDF } from '@/lib/knowledge/parse-pdf';
import { fetchPublisher, PUBLIC_PROTECTOR_ARCHIVE_URL, publisherUrl } from './publisher-fetch';

export interface PublicProtectorArticle {
  slug: string;
  url: string;
  title: string;
  publishedAt: string;
  legacyUrls: string[];
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('PUBLISHER_ARCHIVE_INVALID');
  return value as Record<string, unknown>;
}

async function archive(url: string, deadline: number): Promise<unknown[]> {
  if (Date.now() >= deadline) throw new Error('SCRAPER_DEADLINE');
  const page = await fetchPublisher(url, deadline);
  if (page.status < 200 || page.status >= 300) throw new Error(`PUBLISHER_HTTP_${page.status}`);
  if (!/^application\/json\b/i.test(page.contentType)) throw new Error('PUBLISHER_ARCHIVE_INVALID');
  let payload: unknown;
  try { payload = JSON.parse(page.body.toString('utf8')); } catch { throw new Error('PUBLISHER_ARCHIVE_INVALID'); }
  const data = record(payload).data;
  if (!Array.isArray(data)) throw new Error('PUBLISHER_ARCHIVE_INVALID');
  return data;
}

function article(value: unknown): PublicProtectorArticle {
  const item = record(value);
  const { slug, title, publicationDate, publishedAt, legacyAliases } = item;
  // publishedAt is a CMS migration timestamp, not the statement's date.
  if (item.category !== 'Media Statement' || typeof slug !== 'string' || slug.length > 500
    || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || typeof title !== 'string' || !title.trim()
    || typeof publicationDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(publicationDate)
    || typeof publishedAt !== 'string' || !Number.isFinite(Date.parse(publishedAt))) throw new Error('PUBLISHER_RECORD_INVALID');
  const date = new Date(`${publicationDate}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== publicationDate
    || date.getTime() > Date.now()) throw new Error('PUBLISHER_PUBLICATION_DATE_INVALID');
  if (legacyAliases !== undefined && (!Array.isArray(legacyAliases) || legacyAliases.length > 20)) throw new Error('PUBLISHER_RECORD_INVALID');
  const legacyUrls = new Set<string>();
  for (const alias of legacyAliases ?? []) {
    if (typeof alias !== 'string' || alias.length > 500 || !/^(?:content\/[a-z0-9-]+|node\/\d+)$/.test(alias)) throw new Error('PUBLISHER_RECORD_INVALID');
    legacyUrls.add(`https://www.pprotect.org/?q=${alias}`);
    legacyUrls.add(`https://www.pprotect.org/?${new URLSearchParams({ q: alias })}`);
    legacyUrls.add(`https://www.pprotect.org/${alias}`);
  }
  return { slug, url: `https://www.pprotect.org/media-centre/${slug}`, title: title.trim(),
    publishedAt: date.toISOString(), legacyUrls: [...legacyUrls] };
}

export async function discoverPublicProtectorArticles(deadline: number): Promise<PublicProtectorArticle[]> {
  const values = await archive(PUBLIC_PROTECTOR_ARCHIVE_URL, deadline);
  if (values.length > 20) throw new Error('PUBLISHER_ARCHIVE_INVALID');
  const articles = values.map(article).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
  return [...new Map(articles.map(item => [item.url, item])).values()];
}

export async function fetchPublicProtectorArticle(
  listed: PublicProtectorArticle, deadline: number,
): Promise<{ title: string; body: string; publishedAt: string }> {
  const url = new URL(PUBLIC_PROTECTOR_ARCHIVE_URL);
  url.search = new URLSearchParams({ slug: listed.slug }).toString();
  const values = await archive(url.href, deadline);
  if (values.length !== 1) throw new Error('PUBLISHER_RECORD_INVALID');
  const detail = article(values[0]);
  if (detail.slug !== listed.slug) throw new Error('PUBLISHER_RECORD_INVALID');
  const item = record(values[0]);
  if (item.body !== null && item.body !== undefined && typeof item.body !== 'string') throw new Error('PUBLISHER_RECORD_INVALID');
  const html = load(typeof item.body === 'string' ? item.body : '');
  html('script, style, template, noscript').remove();
  html('p, li, br, div, h1, h2, h3').after(' ');
  let body = html.root().text().replace(/\s+/g, ' ').trim();
  if (!body) body = await documentText(item.document, deadline);
  if (!body) throw new Error('PUBLISHER_CONTENT_MISSING');
  if (Date.now() >= deadline) throw new Error('SCRAPER_DEADLINE');
  return { title: detail.title, body: body.slice(0, 3000), publishedAt: detail.publishedAt };
}

async function documentText(value: unknown, deadline: number): Promise<string> {
  const document = record(value);
  if (document.mime !== 'application/pdf' || typeof document.url !== 'string') throw new Error('PUBLISHER_CONTENT_MISSING');
  // Validate the bucket before opening a socket, including on redirects.
  const fileUrl = publisherUrl(document.url);
  if (fileUrl.hostname !== 'storage.googleapis.com') throw new Error('PUBLISHER_HOST_BLOCKED');
  const file = await fetchPublisher(fileUrl.href, deadline);
  if (file.status < 200 || file.status >= 300) throw new Error(`PUBLISHER_HTTP_${file.status}`);
  if (!/^application\/pdf\b/i.test(file.contentType) || !file.body.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('PUBLISHER_PDF_INVALID');
  if (Date.now() >= deadline) throw new Error('SCRAPER_DEADLINE');
  return (await parsePDF(file.body)).text.trim();
}
