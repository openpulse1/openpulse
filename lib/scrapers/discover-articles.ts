import { load } from 'cheerio';
import type { ScraperConfig } from '@/types';
import { fetchPublisher, publisherUrl } from './publisher-fetch';

export async function discoverArticles(config: ScraperConfig, html: string, cookies: string[], deadline: number): Promise<string[]> {
  const $ = load(html);
  if (config.name === 'IEC') {
    const targets: string[] = [];
    $('button[onclick*="uxNewsItemButton"]').each((_, el) => {
      const target = $(el).attr('onclick')?.match(/__doPostBack\('([^']+)'/)?.[1];
      if (target && !targets.includes(target)) targets.push(target);
    });
    // Ordinary public WebForms navigation, never the restricted institutional API.
    const urls: string[] = [];
    for (const target of targets.slice(0, 10)) {
      const form = new URLSearchParams();
      $('input[type="hidden"][name]').each((_, el) => form.set($(el).attr('name')!, $(el).attr('value') ?? ''));
      form.set('__EVENTTARGET', target); form.set('__EVENTARGUMENT', '');
      const page = await fetchPublisher(config.listing_url, deadline, { form, cookie: cookies.join('; '), manualRedirect: true });
      if (page.status !== 302 || !page.location) throw new Error('IEC_PUBLIC_NAVIGATION_FAILED');
      const url = publisherUrl(new URL(page.location, config.listing_url).href);
      if (url.hostname !== 'www.elections.org.za' || !url.pathname.includes('/News-Article/')) throw new Error('IEC_PUBLIC_NAVIGATION_INVALID');
      if (!urls.includes(url.href)) urls.push(url.href);
    }
    return urls;
  }
  if (config.name === 'SAPS') {
    const urls: string[] = [];
    $('form[action="/newsroom/selnewsdetails.php"] input[name="nid"]').each((_, el) => {
      const id = $(el).attr('value');
      if (id && /^\d+$/.test(id)) urls.push(`${config.article_url_prefix}/newsroom/selnewsdetails.php?nid=${id}`);
    });
    return [...new Set(urls)].slice(0, 10);
  }
  const urls = new Set<string>();
  $(config.selectors.article_links).each((_, el) => {
    const href = $(el).attr('href');
    if (href) urls.add(new URL(href, config.listing_url).href);
  });
  return [...urls].slice(0, 20);
}
