#!/usr/bin/env tsx
/**
 * Captures the Parliament statement that records the Police Minister's suspension.
 *
 *   tsx scripts/capture-m2-parliament-statement.ts <plan|capture> <private out dir>
 *
 * Two GET requests at most: robots.txt, then the statement page, with no redirects followed.
 * The page must still carry the reviewed passage. Writes statement.html, robots.txt and
 * receipt.json (owner-only) and prints the receipt. Never writes to a database.
 */
import { lstatSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { safeRemoteFetch } from '../lib/http/safe-remote-fetch';
import { sha256 } from '../lib/official-documents/catalogues';
import { CAPTURE_DELAY_MS, CAPTURE_USER_AGENT } from './capture-institutions';
import { robotsAllowsCapture } from './lib/institution-robots';

export const parliamentStatement = {
  url: 'https://www.parliament.gov.za/news/ad-hoc-committee-receives-legal-input-following-minister-mchunus-response-findings',
  publisher: 'Parliament of the Republic of South Africa',
  title: 'Ad Hoc Committee Receives Legal Input Following Minister Mchunu’s Response on Findings',
  documentDate: '2026-12-09',
  passage: 'The Minister is currently suspended and on special leave.',
  locator: 'Parliament news statement of 9 December 2026, paragraph 2',
} as const;

/** Visible text of an HTML page with whitespace collapsed, for the passage check. */
export function visibleText(html: string) {
  let text = html;
  for (const tag of ['script', 'style']) {
    const parts: string[] = [];
    let at = 0;
    for (;;) {
      const open = text.toLowerCase().indexOf('<' + tag, at);
      if (open < 0) break;
      const close = text.toLowerCase().indexOf('</' + tag + '>', open);
      parts.push(text.slice(at, open));
      at = close < 0 ? text.length : close + tag.length + 3;
    }
    text = parts.join(' ') + text.slice(at);
  }
  let plain = '';
  let inTag = false;
  for (const char of text) {
    if (char === '<') inTag = true;
    else if (char === '>' && inTag) { inTag = false; plain += ' '; }
    else if (!inTag) plain += char;
  }
  return plain.replaceAll('&nbsp;', ' ').replaceAll('&#8217;', '\u2019').replaceAll('&rsquo;', '\u2019')
    .replaceAll('&amp;', '&').split(/\s/u).filter(Boolean).join(' ');
}

async function main() {
  const [mode, out] = process.argv.slice(2);
  if (!['plan', 'capture'].includes(mode ?? '') || !out || !isAbsolute(out)) throw new Error('M2_STATEMENT_ARGUMENTS_REQUIRED');
  const robotsUrl = new URL('/robots.txt', parliamentStatement.url).href;
  if (mode === 'plan') {
    console.log(JSON.stringify({ requests: [robotsUrl, parliamentStatement.url], redirects: 0 }));
    return;
  }
  const directory = lstatSync(out);
  if (!directory.isDirectory() || (directory.mode & 0o777) !== 0o700) throw new Error('M2_STATEMENT_PRIVATE_DIR_REQUIRED');
  const fetchOnce = (url: string, maxBytes: number) => safeRemoteFetch(url, { userAgent: CAPTURE_USER_AGENT,
    redirect: 'manual', maxBytes, totalTimeoutMs: 30_000 });
  const robots = await fetchOnce(robotsUrl, 500 * 1024);
  const robotsAt = new Date().toISOString();
  if (robots.status !== 200 || robots.finalUrl !== robotsUrl) throw new Error('M2_STATEMENT_ROBOTS_UNAVAILABLE');
  writeFileSync(join(out, 'robots.txt'), robots.body, { flag: 'wx', mode: 0o600 });
  if (!robotsAllowsCapture(robots.body, [parliamentStatement.url])) throw new Error('M2_STATEMENT_ROBOTS_REFUSED');
  await sleep(CAPTURE_DELAY_MS);
  const page = await fetchOnce(parliamentStatement.url, 5 * 1024 * 1024);
  const capturedAt = new Date().toISOString();
  if (page.status !== 200 || page.finalUrl !== parliamentStatement.url) throw new Error('M2_STATEMENT_HTTP_FAILED');
  if (!/^text\/html/iu.test(page.contentType)) throw new Error('M2_STATEMENT_NOT_HTML');
  writeFileSync(join(out, 'statement.html'), page.body, { flag: 'wx', mode: 0o600 });
  const text = visibleText(page.body.toString('utf8'));
  if (!text.includes(parliamentStatement.passage) || !text.includes('9 December 2026')) throw new Error('M2_STATEMENT_PASSAGE_MISSING');
  const receipt = { ...parliamentStatement, sha256: sha256(page.body), bytes: page.body.length, capturedAt,
    robots: { url: robotsUrl, sha256: sha256(robots.body), status: 200, retrievedAt: robotsAt } };
  writeFileSync(join(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  console.log(JSON.stringify(receipt, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'M2_STATEMENT_CAPTURE_FAILED');
    process.exitCode = 1;
  });
}
