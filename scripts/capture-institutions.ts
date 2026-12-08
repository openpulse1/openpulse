import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { load } from 'cheerio';
import { z } from 'zod';
import { INSTITUTION_APPOINTMENT_HOSTS, INSTITUTION_BODIES, isInstitutionAppointmentUrl } from '../lib/entities/connectors/institutions';
import { isOfficeTermNoticeUrl, termCaptureTarget } from '../lib/entities/connectors/reviewed-office-terms';
import { sha256 } from '../lib/entities/non-parliament-evidence';
import { safeRemoteFetch, type SafeRemoteResponse } from '../lib/http/safe-remote-fetch';
import { robotsAllowsCapture } from './lib/institution-robots';

export const CAPTURE_USER_AGENT = 'OpenPulse/1.0 (official document collection)';
export const CAPTURE_REQUEST_CAP = 54;
export const DISCOVERY_REQUEST_CAP = 30;
export const CAPTURE_DELAY_MS = 2_000;
/** Redirect hops followed per planned request; each hop is a counted, archived request. */
export const CAPTURE_MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const ROBOTS_MAX_BYTES = 500 * 1024;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;
const hosts = [...new Set(INSTITUTION_BODIES.map(body => body.host))];

type Body = typeof INSTITUTION_BODIES[number];
type Kind = 'robots' | 'body_page' | 'appointment_notice' | 'cabinet_notice' | 'homepage';
type PageKind = Exclude<Kind, 'robots'>;
type Target = { body: Body['id']; kind: 'body_page' | 'appointment_notice'; url: string; host: string };

const targetFile = z.partialRecord(z.enum(INSTITUTION_BODIES.map(body => body.id)), z.object({
  leadership: z.string().min(1).max(2_048),
  appointment: z.string().min(1).max(2_048).optional(),
}).strict());

function captureUrl(host: Body['host'], value: string, kind: Target['kind']) {
  const url = URL.parse(value, 'https://' + host);
  if (!url || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || url.pathname.toLowerCase() === '/robots.txt') throw new Error('INVALID_CAPTURE_TARGET');
  const admitted = kind === 'body_page' ? url.hostname === host : isInstitutionAppointmentUrl(url, host);
  if (!admitted) throw new Error('INVALID_CAPTURE_TARGET');
  return url.href;
}

function planTargets(bodies: Array<{ body: Body['id']; leadership: string | null; appointment: string | null }>): Target[] {
  return bodies.flatMap(({ body, leadership, appointment }) => {
    const targets: Target[] = [];
    if (leadership) targets.push({ body, kind: 'body_page', url: leadership, host: new URL(leadership).hostname });
    if (appointment) targets.push({ body, kind: 'appointment_notice', url: appointment, host: new URL(appointment).hostname });
    return targets;
  });
}

export function planInstitutionCapture(input?: unknown) {
  const parsed = targetFile.safeParse(input === undefined ? {} : input);
  if (!parsed.success) throw new Error('INVALID_CAPTURE_PLAN');
  const bodies = INSTITUTION_BODIES.map(body => {
    const target = parsed.data[body.id];
    const leadership = target ? captureUrl(body.host, target.leadership, 'body_page') : null;
    const appointment = target?.appointment ? captureUrl(body.host, target.appointment, 'appointment_notice') : null;
    if (appointment !== null && appointment === leadership) throw new Error('DUPLICATE_CAPTURE_TARGET');
    return {
      body: body.id, name: body.officialName, host: body.host, domainStatus: body.domainStatus,
      robots: 'https://' + body.host + '/robots.txt', leadership, appointment,
      status: leadership ? 'planned' as const : 'leadership_path_pending' as const,
    };
  });
  const targets = planTargets(bodies);
  const selectedHosts = [...new Set(targets.map(target => target.host))];
  const maximumHosts = new Set([...hosts, ...INSTITUTION_APPOINTMENT_HOSTS]);
  return {
    hosts: [...hosts], selectedHosts, bodies, userAgent: CAPTURE_USER_AGENT,
    minDelayMs: CAPTURE_DELAY_MS, hardCap: CAPTURE_REQUEST_CAP,
    maximumRequests: maximumHosts.size + bodies.length * 2,
    selectedRequests: selectedHosts.length + targets.length,
  };
}

const termTargetFile = z.object({
  version: z.literal('office-term-capture-v1'),
  notices: z.array(termCaptureTarget).min(1).max(CAPTURE_REQUEST_CAP),
}).strict();

export function planOfficeTermCapture(input: unknown) {
  const parsed = termTargetFile.safeParse(input);
  if (!parsed.success) throw new Error('INVALID_CAPTURE_PLAN');
  const targets = parsed.data.notices.map(target => {
    const url = URL.parse(target.url);
    if (!url || !isOfficeTermNoticeUrl(url)) throw new Error('INVALID_CAPTURE_TARGET');
    return { ...target, url: url.href, host: url.hostname };
  });
  if (new Set(targets.map(target => target.url)).size !== targets.length) throw new Error('DUPLICATE_CAPTURE_TARGET');
  const selectedHosts = [...new Set(targets.map(target => target.host))];
  const selectedRequests = selectedHosts.length + targets.length;
  if (selectedRequests > CAPTURE_REQUEST_CAP) throw new Error('INVALID_SELECTED_REQUEST_COUNT');
  return {
    targets, selectedHosts, selectedRequests, userAgent: CAPTURE_USER_AGENT,
    minDelayMs: CAPTURE_DELAY_MS, hardCap: CAPTURE_REQUEST_CAP,
  };
}

export function planInstitutionDiscovery() {
  return {
    hosts: [...hosts], userAgent: CAPTURE_USER_AGENT, minDelayMs: CAPTURE_DELAY_MS,
    hardCap: DISCOVERY_REQUEST_CAP, maximumRequests: hosts.length * 2,
  };
}

type CaptureRecord = {
  body: Body['id'] | null;
  kind: Kind;
  sourceUrl: string;
  retrievedAt: string;
  sourceSha256: string;
  status: number;
  robotsPolicy?: 'robots_absent';
  redirectTo?: string;
};
type RobotsGap = 'ROBOTS_BLOCKED' | 'ROBOTS_UNAVAILABLE';
type Gap = {
  body: Body['id']; host: string; kind: Kind;
  reason: 'LEADERSHIP_PATH_PENDING' | RobotsGap | 'CAPTURE_FAILED';
};
type CaptureDependencies = {
  fetch: (url: string, options: { userAgent: string; maxBytes: number; redirect: 'manual' }) => Promise<SafeRemoteResponse>;
  save: (record: CaptureRecord, bytes: Buffer) => Promise<void>;
  wait: (ms: number) => Promise<unknown>;
  now: () => Date;
};

/** Follows only HTTPS redirects within the same site (identical host, or the www/apex pair). */
export function redirectTarget(from: string, location: string | undefined) {
  if (!location) return null;
  const source = new URL(from);
  const target = URL.parse(location, source);
  const site = (host: string) => host.replace(/^www\./u, '');
  if (!target || target.protocol !== 'https:' || target.port || target.username || target.password
    || site(target.hostname) !== site(source.hostname)) return null;
  target.hash = '';
  return target.href === source.href ? null : target.href;
}

function createCaptureSession(cap: number, dependencies: CaptureDependencies, strictNotices = false) {
  const robots = new Map<string, Buffer | null>();
  const records: CaptureRecord[] = [];
  let requests = 0;

  async function fetchAndSave(sourceUrl: string, kind: Kind, body: Body['id'] | null, hops = 0): Promise<{
    record: CaptureRecord; bytes: Buffer;
  } | null> {
    // Plans stay within the cap; redirect hops can use it up, and what they crowd out is a gap.
    if (requests >= cap) return null;
    if (requests > 0) await dependencies.wait(CAPTURE_DELAY_MS);
    requests += 1;
    const maxBytes = kind === 'robots' ? ROBOTS_MAX_BYTES : PAGE_MAX_BYTES;
    const response = await dependencies.fetch(sourceUrl, { maxBytes, userAgent: CAPTURE_USER_AGENT, redirect: 'manual' }).catch(() => null);
    if (!response || response.finalUrl !== sourceUrl || response.body.length > maxBytes) return null;
    const record: CaptureRecord = {
      body, kind, sourceUrl, retrievedAt: dependencies.now().toISOString(),
      sourceSha256: sha256(response.body), status: response.status,
    };
    if (kind === 'robots' && (record.status === 404 || record.status === 410)) record.robotsPolicy = 'robots_absent';
    const next = REDIRECT_STATUSES.has(record.status) ? redirectTarget(sourceUrl, response.location) : null;
    if (next) record.redirectTo = next;
    await dependencies.save(record, response.body);
    records.push(record);
    if (next && hops < CAPTURE_MAX_REDIRECTS && (!strictNotices || noticeRedirectAllowed(sourceUrl, next, kind))) {
      return fetchAndSave(next, kind, body, hops + 1);
    }
    return { record, bytes: response.body };
  }

  function noticeRedirectAllowed(from: string, to: string, kind: Kind) {
    const target = new URL(to);
    if (target.hostname !== new URL(from).hostname) return false;
    if (kind === 'robots') return true;
    const rules = robots.get(target.hostname);
    return isOfficeTermNoticeUrl(target) && (rules === null || (rules !== undefined && robotsAllowsCapture(rules, [to])));
  }

  async function robotGap(host: string, urls: string[]): Promise<RobotsGap | null> {
    const captured = await fetchAndSave('https://' + host + '/robots.txt', 'robots', null);
    if (captured?.record.robotsPolicy === 'robots_absent') {
      robots.set(host, null);
      return null;
    }
    if (captured?.record.status !== 200) return 'ROBOTS_UNAVAILABLE';
    try {
      if (!robotsAllowsCapture(captured.bytes, urls)) return 'ROBOTS_BLOCKED';
      robots.set(host, captured.bytes);
      return null;
    } catch {
      return 'ROBOTS_UNAVAILABLE';
    }
  }

  async function capturePage(url: string, kind: PageKind, body: Body['id'] | null) {
    const captured = await fetchAndSave(url, kind, body);
    return captured?.record.status === 200 && captured.bytes.length ? captured : null;
  }

  return { robotGap, capturePage, result: () => ({ requests, records }) };
}

/** The CLI supplies the real fetcher only after an interactive confirmation. */
export async function runInstitutionCapture(input: unknown, confirmation: string, dependencies: CaptureDependencies) {
  if (confirmation !== 'yes') throw new Error('CAPTURE_NOT_CONFIRMED');
  const plan = planInstitutionCapture(input);
  if (plan.selectedRequests === 0 || plan.selectedRequests > CAPTURE_REQUEST_CAP) throw new Error('INVALID_SELECTED_REQUEST_COUNT');
  const session = createCaptureSession(CAPTURE_REQUEST_CAP, dependencies);
  const gaps: Gap[] = plan.bodies.filter(body => !body.leadership).map(body => ({
    body: body.body, host: body.host, kind: 'body_page', reason: 'LEADERSHIP_PATH_PENDING',
  }));
  const targets = planTargets(plan.bodies);
  const hostGaps = new Map<string, RobotsGap | null>();
  const reported = new Set<string>();
  for (const target of targets) {
    if (!hostGaps.has(target.host)) {
      const urls = targets.filter(item => item.host === target.host).map(item => item.url);
      hostGaps.set(target.host, await session.robotGap(target.host, urls));
    }
    const reason = hostGaps.get(target.host);
    if (reason) {
      const key = target.body + ':' + target.host;
      if (!reported.has(key)) gaps.push({ body: target.body, host: target.host, kind: 'robots', reason });
      reported.add(key);
    } else if (!await session.capturePage(target.url, target.kind, target.body)) {
      gaps.push({ body: target.body, host: target.host, kind: target.kind, reason: 'CAPTURE_FAILED' });
    }
  }
  const bodyOrder = new Map(plan.bodies.map((body, index) => [body.body, index]));
  gaps.sort((left, right) => bodyOrder.get(left.body)! - bodyOrder.get(right.body)!);
  return { ...session.result(), gaps };
}

export async function runOfficeTermCapture(input: unknown, confirmation: string, dependencies: CaptureDependencies) {
  if (confirmation !== 'yes') throw new Error('CAPTURE_NOT_CONFIRMED');
  const plan = planOfficeTermCapture(input);
  const session = createCaptureSession(plan.hardCap, dependencies, true);
  const gaps: { url: string; reason: RobotsGap | 'CAPTURE_FAILED' }[] = [];
  for (const host of plan.selectedHosts) {
    const targets = plan.targets.filter(target => target.host === host);
    const reason = await session.robotGap(host, targets.map(target => target.url));
    for (const target of targets) {
      if (reason) gaps.push({ url: target.url, reason });
      else if (!await session.capturePage(target.url, target.kind, 'body' in target ? target.body : null)) {
        gaps.push({ url: target.url, reason: 'CAPTURE_FAILED' });
      }
    }
  }
  return { ...session.result(), gaps };
}

const linkTerms = ['leadership', 'management', 'executive', 'executives', 'commissioner', 'commissioners',
  'about', 'who we are', 'board', 'boards'];
const linkWords = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

function pathWords(path: string) {
  try {
    return linkWords(decodeURIComponent(path));
  } catch {
    return linkWords(path);
  }
}

function discoveryLinks(bytes: Buffer, sourceUrl: string, sourceSha256: string) {
  const $ = load(bytes.toString('utf8'));
  const host = new URL(sourceUrl).hostname;
  const base = URL.parse($('base[href]').first().attr('href') ?? sourceUrl, sourceUrl)?.href ?? sourceUrl;
  return $('a[href]').toArray().flatMap(anchor => {
    const rawHref = $(anchor).attr('href')?.trim();
    if (!rawHref || rawHref.startsWith('#')) return [];
    const url = URL.parse(rawHref, base);
    if (!url || url.hostname !== host || !['http:', 'https:'].includes(url.protocol)
      || url.port || url.username || url.password) return [];
    const anchorText = $(anchor).text().replace(/\s+/gu, ' ').trim();
    return [{ href: url.href, anchorText, sourceSha256, words: [linkWords(anchorText), pathWords(url.pathname)] }];
  });
}

function candidatesFor(links: ReturnType<typeof discoveryLinks>, body: Body) {
  const terms = [...linkTerms, linkWords(body.headTitle)];
  const seen = new Set<string>();
  return links.flatMap(({ words, ...link }) => {
    const matches = terms.some(term => words.some(text => (' ' + text + ' ').includes(' ' + term + ' ')));
    const key = JSON.stringify([link.href, link.anchorText]);
    if (!matches || seen.has(key)) return [];
    seen.add(key);
    return [link];
  });
}

export async function runInstitutionDiscovery(confirmation: string, dependencies: CaptureDependencies) {
  if (confirmation !== 'yes') throw new Error('CAPTURE_NOT_CONFIRMED');
  const plan = planInstitutionDiscovery();
  if (plan.maximumRequests > plan.hardCap) throw new Error('INVALID_SELECTED_REQUEST_COUNT');
  const session = createCaptureSession(DISCOVERY_REQUEST_CAP, dependencies);
  const gaps: Gap[] = [];
  const linksByHost = new Map<string, ReturnType<typeof discoveryLinks>>();
  for (const host of plan.hosts) {
    const home = 'https://' + host + '/';
    const reason = await session.robotGap(host, [home]);
    const page = reason ? null : await session.capturePage(home, 'homepage', null);
    if (page) linksByHost.set(host, discoveryLinks(page.bytes, page.record.sourceUrl, page.record.sourceSha256));
    else for (const body of INSTITUTION_BODIES.filter(body => body.host === host)) {
      gaps.push({ body: body.id, host, kind: reason ? 'robots' : 'homepage', reason: reason ?? 'CAPTURE_FAILED' });
    }
  }
  const candidates = INSTITUTION_BODIES.map(body => ({
    body: body.id, host: body.host, links: candidatesFor(linksByHost.get(body.host) ?? [], body),
  }));
  return { ...session.result(), gaps, candidates };
}

async function captureArchive() {
  const root = join(homedir(), 'openpulse-acquisition');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const directory = await mkdtemp(join(root, 'institutions-'));
  const seen = new Set<string>();
  return {
    directory,
    async save(record: CaptureRecord, bytes: Buffer) {
      const filename = record.sourceSha256 + '.bin';
      if (!seen.has(filename)) {
        await writeFile(join(directory, filename), bytes, { flag: 'wx', mode: 0o600 });
        await appendFile(join(directory, 'SHA256SUMS'), record.sourceSha256 + '  ' + filename + '\n', { mode: 0o600 });
        seen.add(filename);
      }
      await appendFile(join(directory, 'receipts.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 });
    },
    async writeJson(name: 'result.json' | 'candidates.json', data: unknown) {
      await writeFile(join(directory, name), JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    },
  };
}

async function loadTargets(path: string | undefined): Promise<unknown> {
  if (!path) return undefined;
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    throw new Error('CAPTURE_PLAN_UNREADABLE');
  }
}

async function confirmCapture() {
  if (!process.stdin.isTTY) throw new Error('INTERACTIVE_CONFIRMATION_REQUIRED');
  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const confirmation = await terminal.question('Type yes to capture the listed pages: ').finally(() => terminal.close());
  if (confirmation !== 'yes') throw new Error('CAPTURE_NOT_CONFIRMED');
  return confirmation;
}

export async function main(args = process.argv.slice(2)) {
  const [mode, path] = args;
  const terms = mode === 'plan-terms' || mode === 'apply-terms';
  if ((!terms && mode !== 'plan' && mode !== 'apply' && mode !== 'discover') || args.length > 2
    || ((terms || mode === 'apply') && !path) || (mode === 'discover' && path)) {
    throw new Error('USAGE: capture-institutions <plan|apply> [targets.json] | discover | <plan-terms|apply-terms> targets.json');
  }
  const input = await loadTargets(path);
  let plan;
  if (terms) plan = planOfficeTermCapture(input);
  else if (mode === 'discover') plan = planInstitutionDiscovery();
  else plan = planInstitutionCapture(input);
  console.log(JSON.stringify(plan, null, 2));
  if (mode === 'plan' || mode === 'plan-terms') return;
  if ('selectedRequests' in plan && !plan.selectedRequests) throw new Error('NO_CAPTURE_TARGETS');

  const confirmation = await confirmCapture();
  const archive = await captureArchive();
  const dependencies: CaptureDependencies = {
    fetch: (url, options) => safeRemoteFetch(url, { ...options, totalTimeoutMs: 20_000 }),
    save: archive.save,
    wait: sleep,
    now: () => new Date(),
  };
  let result;
  if (mode === 'apply-terms') result = await runOfficeTermCapture(input, confirmation, dependencies);
  else if (mode === 'discover') result = await runInstitutionDiscovery(confirmation, dependencies);
  else result = await runInstitutionCapture(input, confirmation, dependencies);
  if ('candidates' in result) await archive.writeJson('candidates.json', result.candidates);
  await archive.writeJson('result.json', result);
  console.log(JSON.stringify({ directory: archive.directory, requests: result.requests, gaps: result.gaps }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'INSTITUTION_CAPTURE_FAILED');
    process.exitCode = 1;
  });
}
