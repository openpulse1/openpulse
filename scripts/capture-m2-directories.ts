#!/usr/bin/env tsx
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { CABINET_DIRECTORY_URL, parseCabinetDirectory } from '../lib/entities/connectors/cabinet';
import { PARLIAMENT_MEMBERS_URL, parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { safeRemoteFetch } from '../lib/http/safe-remote-fetch';
import { robotsAllowsCapture } from './lib/institution-robots';
import { CAPTURE_DELAY_MS, CAPTURE_USER_AGENT } from './capture-institutions';

const targets = [
  { key: 'parliament', url: PARLIAMENT_MEMBERS_URL, robots: 'https://www.parliament.gov.za/robots.txt' },
  { key: 'cabinet', url: CABINET_DIRECTORY_URL, robots: 'https://www.gov.za/robots.txt' },
] as const;
const hash = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type Fetch = typeof safeRemoteFetch;

export const directoryCapturePlan = {
  targets, maxRequests: 4, delayMs: CAPTURE_DELAY_MS, userAgent: CAPTURE_USER_AGENT, redirects: 0,
};

export async function captureDirectories(out: string, approval: string, fetch: Fetch, wait = sleep, now = () => new Date()) {
  if (approval !== 'yes' || !isAbsolute(out)) throw new Error('M2_CAPTURE_NOT_CONFIRMED');
  await mkdir(out, { mode: 0o700 });
  const reports = [];
  let requests = 0;
  const archive = async (url: string, name: string, maxBytes: number) => {
    if (requests++) await wait(CAPTURE_DELAY_MS);
    const result = await fetch(url, { userAgent: CAPTURE_USER_AGENT, maxBytes, totalTimeoutMs: 20_000, redirect: 'manual' });
    if (result.finalUrl !== url || result.body.length > maxBytes) throw new Error('M2_CAPTURE_RESPONSE_INVALID');
    const receipt = { url, sha256: hash(result.body), retrievedAt: now().toISOString() };
    await writeFile(join(out, name), result.body, { mode: 0o600, flag: 'wx' });
    return { ...result, receipt };
  };
  for (const target of targets) {
    const robots = await archive(target.robots, target.key + '.robots.txt', 500 * 1024);
    if (robots.status !== 404 && robots.status !== 410) {
      if (robots.status !== 200 || !robotsAllowsCapture(robots.body, [target.url])) throw new Error('M2_DIRECTORY_ROBOTS_REFUSED');
    }
    const page = await archive(target.url, target.key + '.html', 2_000_000);
    if (page.status !== 200 || !page.body.length) throw new Error('M2_DIRECTORY_CAPTURE_FAILED');
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(page.body);
    if (hash(raw) !== page.receipt.sha256) throw new Error('M2_DIRECTORY_ENCODING_MISMATCH');
    if (target.key === 'parliament') parseParliamentDirectory(raw);
    else parseCabinetDirectory(raw, target.url, page.receipt.retrievedAt);
    reports.push({ directory: page.receipt, robots: { ...robots.receipt, status: robots.status } });
  }
  const receipts = JSON.stringify({ version: 'm2-directory-archives-v1',
    parliament: reports[0].directory, cabinet: reports[1].directory }, null, 2) + '\n';
  await writeFile(join(out, 'archives.json'), receipts, { mode: 0o600, flag: 'wx' });
  await writeFile(join(out, 'robots-receipts.json'), JSON.stringify(reports.map(row => row.robots), null, 2) + '\n',
    { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ requests, archive: join(out, 'archives.json'), sha256: hash(receipts) }));
}

async function main(args: string[]) {
  const [mode, out, ...extra] = args;
  if (extra.length || !['plan', 'apply'].includes(mode) || (mode === 'plan' && out)
    || (mode === 'apply' && (!out || !isAbsolute(out)))) throw new Error('USE_M2_CAPTURE_PLAN_OR_APPLY_ABSOLUTE_NEW_PATH');
  console.log(JSON.stringify(directoryCapturePlan, null, 2));
  if (mode === 'plan') return;
  if (!process.stdin.isTTY) throw new Error('INTERACTIVE_CONFIRMATION_REQUIRED');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const approval = await terminal.question('Type yes to capture the two directories: ').finally(() => terminal.close());
  await captureDirectories(out, approval, safeRemoteFetch);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'M2_DIRECTORY_CAPTURE_REFUSED');
    process.exitCode = 1;
  });
}
