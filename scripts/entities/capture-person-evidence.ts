#!/usr/bin/env tsx
/**
 * I fetch original public pages for the two-batch fixture people and keep the exact response bytes.
 * plan is read-only; apply needs the typed yes on stdin. Every request is a plain GET through the
 * repository's safe remote fetch; a URL is attempted once, never retried; robots.txt is honoured;
 * every hop must stay on the person-publication guard's own publisher list; the whole capture is
 * capped at 60 requests, counting robots.txt requests and redirect hops.
 */
import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { load } from 'cheerio';
import { z } from 'zod';
import { safeRemoteFetch } from '../../lib/http/safe-remote-fetch';
import { personPublisherPolicy } from '../../lib/entities/person-identity';

// Person sources expire after PERSON_MAX_AGE_DAYS, so a later proof needs a fresh capture set. Each
// set lives in its own dated folder with its own request ledger; earlier sets are never rewritten.
const CAPTURE_SET = process.env.PERSON_CAPTURE_SET ?? '';
if (CAPTURE_SET !== '' && !/^\d{8}$/u.test(CAPTURE_SET)) throw new Error('PERSON_CAPTURE_SET_INVALID');
export const CAPTURE_ROOT = '/home/lunga/openpulse-evidence/two-batch-20261105/captures'
  + (CAPTURE_SET === '' ? '' : '-' + CAPTURE_SET);
const MAX_REQUESTS = 60;
const MAX_REDIRECTS = 3;
const MAX_BODY_BYTES = 2_000_000; // validate_person_identity_archive refuses a larger retained response.
const USER_AGENT_TOKEN = 'openpulse';
const MIN_HOST_GAP_MS = 2_000;
const MAX_CRAWL_DELAY_SECONDS = 180;

const targetSchema = z.object({ person: z.string().min(3).max(256), url: z.url() }).strict();
const targetFileSchema = z.object({ version: z.literal('entity-m1-capture-targets-v1'),
  targets: z.array(targetSchema).min(1).max(60) }).strict();
export const captureMetaSchema = z.object({ version: z.literal('entity-m1-capture-v1'), capture_id: z.string(),
  requested_url: z.url(), final_url: z.url(), status: z.number().int(), content_type: z.string(),
  fetched_at: z.iso.datetime({ offset: true }), bytes: z.number().int().nonnegative(),
  raw_sha256: z.string().regex(/^[a-f0-9]{64}$/u), title: z.string().nullable(), usable: z.boolean(),
  unusable_reason: z.string().nullable() }).strict();
export type CaptureMeta = z.infer<typeof captureMetaSchema>;

function digest(value: Uint8Array | string) { return createHash('sha256').update(value).digest('hex'); }
export function captureId(url: string) { return 'c-' + digest(url).slice(0, 16); }

/**
 * The exact text the person-research guard derives from a retained response (`readable` in
 * lib/entities/person-research.ts): the guard itself rejects any quote this rendering does not reproduce.
 */
export function retainedText(raw: string): string {
  const $ = load(raw);
  $('script,style,noscript,template,svg').remove();
  $('*').each((_index, node) => { $(node).prepend(' ').append(' '); });
  return $('body').text().normalize('NFC').replace(/\s+/gu, ' ').trim();
}

interface LogLine { kind: 'robots' | 'page'; requested_url: string; requests: number; at?: string }
function logPath() { return join(CAPTURE_ROOT, 'fetch-log.jsonl'); }
function readLog(): LogLine[] {
  if (!existsSync(logPath())) return [];
  return readFileSync(logPath(), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as LogLine);
}
function appendLog(line: Record<string, unknown>) { appendFileSync(logPath(), JSON.stringify(line) + '\n', { mode: 0o600 }); }

/** Every hop passes through here, so a redirect cannot leave the guard's publisher list or the request cap unnoticed. */
function guardedResolver(counter: { requests: number }) {
  return async (hostname: string, options: { all: true; verbatim: true }) => {
    if (!personPublisherPolicy('https://' + hostname + '/')) throw new Error('HOST_NOT_ON_GUARD_PUBLISHER_LIST');
    counter.requests += 1;
    return lookup(hostname, options);
  };
}
function failureCode(error: unknown) {
  return error instanceof Error && /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : 'REQUEST_FAILED';
}

interface RobotsRule { allow: boolean; pattern: string }
export function parseRobots(text: string, token = USER_AGENT_TOKEN) {
  const groups: Array<{ agents: string[]; rules: RobotsRule[]; crawlDelay: number | null }> = [];
  let current: (typeof groups)[number] | null = null, readingAgents = false;
  for (const raw of text.split(/\r?\n/u)) {
    const hash = raw.indexOf('#'), line = hash < 0 ? raw : raw.slice(0, hash), colon = line.indexOf(':');
    if (colon < 1) continue;
    const field = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!readingAgents) { current = { agents: [], rules: [], crawlDelay: null }; groups.push(current); }
      current!.agents.push(value.toLowerCase()); readingAgents = true; continue;
    }
    readingAgents = false;
    if (!current) continue;
    if ((field === 'allow' || field === 'disallow') && value) current.rules.push({ allow: field === 'allow', pattern: value });
    if (field === 'crawl-delay' && Number.isFinite(Number(value))) current.crawlDelay = Number(value);
  }
  const named = groups.filter(group => group.agents.some(agent => agent !== '*' && token.includes(agent)));
  const chosen = named.length ? named : groups.filter(group => group.agents.includes('*'));
  const rules = chosen.flatMap(group => group.rules);
  const crawlDelay = Math.max(0, ...chosen.map(group => group.crawlDelay ?? 0));
  const matches = (pattern: string, path: string) => new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*/gu, '.*').replace(/\\\$$/u, '$')).test(path);
  return { crawlDelay, allowed(path: string) {
    let best: RobotsRule | null = null;
    for (const rule of rules) {
      if (matches(rule.pattern, path) && (!best || rule.pattern.length > best.pattern.length
        || (rule.pattern.length === best.pattern.length && rule.allow))) best = rule;
    }
    return !best || best.allow;
  } };
}

async function robotsFor(host: string, used: () => number) {
  const robotsDir = join(CAPTURE_ROOT, 'robots'), file = join(robotsDir, host + '.txt'), metaFile = file + '.json';
  mkdirSync(robotsDir, { recursive: true, mode: 0o700 });
  if (existsSync(metaFile)) {
    const meta = JSON.parse(readFileSync(metaFile, 'utf8')) as { policy: 'rules' | 'allow_all' | 'deny_all' };
    return meta.policy === 'rules' ? parseRobots(readFileSync(file, 'utf8'))
      : { crawlDelay: 0, allowed: () => meta.policy === 'allow_all' };
  }
  if (used() + MAX_REDIRECTS + 1 > MAX_REQUESTS) throw new Error('REQUEST_CAP_REACHED');
  const url = 'https://' + host + '/robots.txt', counter = { requests: 0 }, fetchedAt = new Date().toISOString();
  let policy: 'rules' | 'allow_all' | 'deny_all', status: number | null = null, error: string | null = null;
  try {
    const response = await safeRemoteFetch(url, { maxBytes: 512_000, timeoutMs: 20_000, totalTimeoutMs: 30_000,
      maxRedirects: MAX_REDIRECTS, resolver: guardedResolver(counter) });
    status = response.status;
    writeFileSync(file, response.body, { mode: 0o600 });
    // RFC 9309: a 4xx means no restriction is published; anything else unreadable means assume disallowed.
    policy = response.status === 200 ? 'rules' : response.status >= 400 && response.status < 500 ? 'allow_all' : 'deny_all';
  } catch (caught) { error = failureCode(caught); policy = 'deny_all'; }
  writeFileSync(metaFile, JSON.stringify({ url, status, policy, error, fetched_at: fetchedAt }, null, 2) + '\n', { mode: 0o600 });
  appendLog({ kind: 'robots', requested_url: url, requests: counter.requests, status, policy, error, at: fetchedAt });
  return policy === 'rules' ? parseRobots(readFileSync(file, 'utf8')) : { crawlDelay: 0, allowed: () => policy === 'allow_all' };
}

function isUtf8(bytes: Buffer) {
  try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; }
}
function usability(status: number, contentType: string, finalUrl: string, body: Buffer): string | null {
  if (status !== 200) return 'http_status_' + status;
  if (!/^text\/(?:html|plain)\b|^application\/xhtml\+xml\b/iu.test(contentType)) return 'content_type_requires_reviewed_extractor';
  if (new URL(finalUrl).protocol !== 'https:' || new URL(finalUrl).hash || !personPublisherPolicy(finalUrl)) return 'final_url_outside_guard_policy';
  if (body.length > MAX_BODY_BYTES) return 'response_over_guard_limit';
  if (!isUtf8(body) || body.includes(0)) return 'response_not_lossless_utf8';
  return null;
}

async function captureOne(target: z.infer<typeof targetSchema>, used: () => number, lastHit: Map<string, number>) {
  const url = new URL(target.url), id = captureId(target.url), directory = join(CAPTURE_ROOT, id);
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) throw new Error('HTTPS_PUBLIC_URL_REQUIRED');
  if (!personPublisherPolicy(target.url)) throw new Error('URL_NOT_ON_GUARD_PUBLISHER_LIST');
  const log = readLog();
  // A line with no request (robots refused it, or the crawl delay was over bound) sent nothing to the publisher.
  if (log.some(line => line.kind === 'page' && line.requested_url === target.url && line.requests > 0)) return { url: target.url, outcome: 'already_attempted' };
  const robots = await robotsFor(url.host, used);
  if (!robots.allowed(url.pathname + url.search)) {
    appendLog({ kind: 'page', requested_url: target.url, person: target.person, requests: 0, outcome: 'robots_disallowed', at: new Date().toISOString() });
    return { url: target.url, outcome: 'robots_disallowed' };
  }
  if (robots.crawlDelay > MAX_CRAWL_DELAY_SECONDS) {
    appendLog({ kind: 'page', requested_url: target.url, person: target.person, requests: 0, outcome: 'crawl_delay_over_bound', at: new Date().toISOString() });
    return { url: target.url, outcome: 'crawl_delay_over_bound' };
  }
  if (used() + MAX_REDIRECTS + 1 > MAX_REQUESTS) throw new Error('REQUEST_CAP_REACHED');
  // The crawl delay is measured from this publisher's last request of any kind, including earlier runs.
  const earlier = readLog().filter(line => line.requests > 0 && new URL(line.requested_url).host === url.host)
    .map(line => Date.parse(line.at ?? '')).filter(Number.isFinite);
  const previous = Math.max(lastHit.get(url.host) ?? 0, ...earlier);
  const gap = Math.max(MIN_HOST_GAP_MS, robots.crawlDelay * 1000), wait = previous + gap - Date.now();
  if (wait > 0) await new Promise(done => setTimeout(done, wait));
  lastHit.set(url.host, Date.now());
  const counter = { requests: 0 }, fetchedAt = new Date().toISOString();
  try {
    const response = await safeRemoteFetch(target.url, { maxBytes: MAX_BODY_BYTES + 1_000_000, timeoutMs: 25_000,
      totalTimeoutMs: 40_000, maxRedirects: MAX_REDIRECTS, resolver: guardedResolver(counter) });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, 'response.bin'), response.body, { mode: 0o600 });
    const unusable = usability(response.status, response.contentType, response.finalUrl, response.body);
    const title = unusable ? null : load(response.body.toString('utf8'))('title').first().text().replace(/\s+/gu, ' ').trim().slice(0, 500) || null;
    const meta = captureMetaSchema.parse({ version: 'entity-m1-capture-v1', capture_id: id, requested_url: target.url,
      final_url: response.finalUrl, status: response.status, content_type: response.contentType, fetched_at: fetchedAt,
      bytes: response.body.length, raw_sha256: digest(response.body), title, usable: unusable === null, unusable_reason: unusable });
    writeFileSync(join(directory, 'meta.json'), JSON.stringify(meta, null, 2) + '\n', { mode: 0o600 });
    appendLog({ kind: 'page', requested_url: target.url, person: target.person, requests: counter.requests, capture_id: id,
      final_url: response.finalUrl, status: response.status, content_type: response.contentType, bytes: response.body.length,
      raw_sha256: meta.raw_sha256, outcome: unusable ?? 'retained', at: fetchedAt });
    return { url: target.url, outcome: unusable ?? 'retained', status: response.status, bytes: response.body.length };
  } catch (caught) {
    appendLog({ kind: 'page', requested_url: target.url, person: target.person, requests: counter.requests, outcome: 'failed', error: failureCode(caught), at: fetchedAt });
    return { url: target.url, outcome: 'failed', error: failureCode(caught) };
  }
}

/** Sums every retained file so the captures can be checked independently of this script. */
export function writeCaptureSums() {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name !== 'SHA256SUMS') files.push(path);
    }
  };
  walk(CAPTURE_ROOT);
  writeFileSync(join(CAPTURE_ROOT, 'SHA256SUMS'), files.map(path =>
    digest(readFileSync(path)) + '  ' + relative(CAPTURE_ROOT, path)).join('\n') + '\n', { mode: 0o600 });
  return files.length;
}

export async function main(argv = process.argv.slice(2)) {
  const command = argv[0], file = argv[1];
  if ((command !== 'plan' && command !== 'apply' && command !== 'sums') || (command !== 'sums' && !file)) {
    throw new Error('USAGE: capture-person-evidence plan|apply TARGETS.json, or sums');
  }
  mkdirSync(CAPTURE_ROOT, { recursive: true, mode: 0o700 });
  if (command === 'sums') { console.log(JSON.stringify({ files: writeCaptureSums() })); return; }
  const targets = targetFileSchema.parse(JSON.parse(readFileSync(resolve(file), 'utf8'))).targets;
  const log = readLog(), used = () => readLog().reduce((total, line) => total + line.requests, 0);
  const pending = targets.filter(target => !log.some(line => line.kind === 'page' && line.requested_url === target.url && line.requests > 0));
  console.log(JSON.stringify({ command, requests_used: used(), cap: MAX_REQUESTS, targets: targets.length, pending: pending.length,
    off_list: targets.filter(target => !personPublisherPolicy(target.url)).map(target => target.url) }));
  if (command === 'plan') return;
  if (readFileSync(0, 'utf8').trim() !== 'yes') throw new Error('TYPED_YES_REQUIRED');
  const lastHit = new Map<string, number>();
  for (const target of pending) {
    try { console.log(JSON.stringify({ person: target.person, ...(await captureOne(target, used, lastHit)) })); }
    catch (error) { console.log(JSON.stringify({ person: target.person, url: target.url, stopped: failureCode(error) })); break; }
  }
  console.log(JSON.stringify({ requests_used: used(), files_summed: writeCaptureSums() }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(failureCode(error)); process.exitCode = 1; });
}
