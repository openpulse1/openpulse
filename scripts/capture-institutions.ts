import { appendFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { INSTITUTION_BODIES } from '../lib/entities/connectors/institutions';
import { sha256 } from '../lib/entities/non-parliament-evidence';
import { safeRemoteFetch, type SafeRemoteResponse } from '../lib/http/safe-remote-fetch';
import { robotsAllowsCapture } from './lib/institution-robots';

export const CAPTURE_USER_AGENT = 'OpenPulse/1.0 (official document collection)';
export const CAPTURE_REQUEST_CAP = 54;
export const CAPTURE_DELAY_MS = 2_000;

const ROBOTS_MAX_BYTES = 500 * 1024;
const PAGE_MAX_BYTES = 2 * 1024 * 1024;

type Body = typeof INSTITUTION_BODIES[number];
type Kind = 'robots' | 'body_page' | 'appointment_notice';

const targetFile = z.partialRecord(z.enum(INSTITUTION_BODIES.map(body => body.id)), z.object({
  leadership: z.string().min(1).max(2_048),
  appointment: z.string().min(1).max(2_048).optional(),
}).strict());

function captureUrl(host: Body['host'], value: string): string {
  const url = URL.parse(value, 'https://' + host);
  if (!url || url.origin !== 'https://' + host || url.username || url.password || url.hash
    || url.pathname.toLowerCase() === '/robots.txt') throw new Error('INVALID_CAPTURE_TARGET');
  return url.href;
}

export function planInstitutionCapture(input?: unknown) {
  const parsed = targetFile.safeParse(input === undefined ? {} : input);
  if (!parsed.success) throw new Error('INVALID_CAPTURE_PLAN');
  const bodies = INSTITUTION_BODIES.map(body => {
    const target = parsed.data[body.id];
    const leadership = target ? captureUrl(body.host, target.leadership) : null;
    const appointment = target?.appointment ? captureUrl(body.host, target.appointment) : null;
    if (appointment !== null && appointment === leadership) throw new Error('DUPLICATE_CAPTURE_TARGET');
    return {
      body: body.id, name: body.officialName, host: body.host, domainStatus: body.domainStatus,
      robots: 'https://' + body.host + '/robots.txt', leadership, appointment,
      status: leadership ? 'planned' as const : 'leadership_path_pending' as const,
    };
  });
  const hosts = [...new Set(bodies.map(body => body.host))];
  const selected = bodies.filter(body => body.leadership);
  return {
    hosts, bodies, userAgent: CAPTURE_USER_AGENT, minDelayMs: CAPTURE_DELAY_MS, hardCap: CAPTURE_REQUEST_CAP,
    maximumRequests: hosts.length + bodies.length * 2,
    selectedRequests: new Set(selected.map(body => body.host)).size + selected.length
      + selected.filter(body => body.appointment).length,
  };
}

type CaptureRecord = {
  body: Body['id'] | null;
  kind: Kind;
  sourceUrl: string;
  retrievedAt: string;
  sourceSha256: string;
  status: number;
};
type Gap = {
  body: Body['id']; host: Body['host']; kind: Kind;
  reason: 'LEADERSHIP_PATH_PENDING' | 'ROBOTS_BLOCKED' | 'ROBOTS_UNAVAILABLE' | 'CAPTURE_FAILED';
};
type CaptureDependencies = {
  fetch: (url: string, options: { userAgent: string; maxBytes: number }) => Promise<SafeRemoteResponse>;
  save: (record: CaptureRecord, bytes: Buffer) => Promise<void>;
  wait: (ms: number) => Promise<unknown>;
  now: () => Date;
};
type PlannedBody = ReturnType<typeof planInstitutionCapture>['bodies'][number];
type RobotsGap = 'ROBOTS_BLOCKED' | 'ROBOTS_UNAVAILABLE';

/** The CLI supplies the real fetcher only after an interactive confirmation. */
export async function runInstitutionCapture(input: unknown, confirmation: string, dependencies: CaptureDependencies) {
  if (confirmation !== 'yes') throw new Error('CAPTURE_NOT_CONFIRMED');
  const plan = planInstitutionCapture(input);
  if (plan.selectedRequests === 0 || plan.selectedRequests > CAPTURE_REQUEST_CAP) throw new Error('INVALID_SELECTED_REQUEST_COUNT');
  const records: CaptureRecord[] = [];
  const gaps: Gap[] = [];
  let requests = 0;

  async function fetchAndSave(sourceUrl: string, kind: Kind, body: Body['id'] | null) {
    if (requests >= CAPTURE_REQUEST_CAP) throw new Error('CAPTURE_REQUEST_CAP');
    if (requests > 0) await dependencies.wait(CAPTURE_DELAY_MS);
    requests += 1;
    const maxBytes = kind === 'robots' ? ROBOTS_MAX_BYTES : PAGE_MAX_BYTES;
    const response = await dependencies.fetch(sourceUrl, { maxBytes, userAgent: CAPTURE_USER_AGENT }).catch(() => null);
    if (!response || response.finalUrl !== sourceUrl || response.body.length > maxBytes) return null;
    const record = {
      body, kind, sourceUrl, retrievedAt: dependencies.now().toISOString(),
      sourceSha256: sha256(response.body), status: response.status,
    };
    await dependencies.save(record, response.body);
    records.push(record);
    return response;
  }

  async function robotGap(body: PlannedBody): Promise<RobotsGap | null> {
    const robots = await fetchAndSave(body.robots, 'robots', null);
    if (robots?.status !== 200) return 'ROBOTS_UNAVAILABLE';
    const urls = plan.bodies.filter(entry => entry.host === body.host)
      .flatMap(entry => [entry.leadership, entry.appointment].filter(url => url !== null));
    try {
      return robotsAllowsCapture(robots.body, urls) ? null : 'ROBOTS_BLOCKED';
    } catch {
      return 'ROBOTS_UNAVAILABLE';
    }
  }

  async function capturePage(body: PlannedBody, kind: Exclude<Kind, 'robots'>, url: string) {
    const response = await fetchAndSave(url, kind, body.body);
    if (response?.status !== 200 || response.body.length === 0) {
      gaps.push({ body: body.body, host: body.host, kind, reason: 'CAPTURE_FAILED' });
    }
  }

  const hostGaps = new Map<Body['host'], RobotsGap | null>();
  for (const body of plan.bodies) {
    if (!body.leadership) {
      gaps.push({ body: body.body, host: body.host, kind: 'body_page', reason: 'LEADERSHIP_PATH_PENDING' });
      continue;
    }
    if (!hostGaps.has(body.host)) {
      hostGaps.set(body.host, await robotGap(body));
    }
    const hostGap = hostGaps.get(body.host);
    if (hostGap) {
      gaps.push({ body: body.body, host: body.host, kind: 'robots', reason: hostGap });
      continue;
    }
    await capturePage(body, 'body_page', body.leadership);
    if (body.appointment) await capturePage(body, 'appointment_notice', body.appointment);
  }
  return { requests, records, gaps };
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
  };
}

export async function main(args = process.argv.slice(2)) {
  const [mode, path] = args;
  if ((mode !== 'plan' && mode !== 'apply') || args.length > 2 || (mode === 'apply' && !path)) {
    throw new Error('USAGE: capture-institutions <plan|apply> [targets.json]');
  }
  let input: unknown;
  if (path) {
    try {
      input = JSON.parse(await readFile(path, 'utf8'));
    } catch {
      throw new Error('CAPTURE_PLAN_UNREADABLE');
    }
  }
  const plan = planInstitutionCapture(input);
  console.log(JSON.stringify(plan, null, 2));
  if (mode === 'plan') return;
  if (!plan.selectedRequests) throw new Error('NO_CAPTURE_TARGETS');
  if (!process.stdin.isTTY) throw new Error('INTERACTIVE_CONFIRMATION_REQUIRED');

  const terminal = createInterface({ input: process.stdin, output: process.stderr });
  const confirmation = await terminal.question('Type yes to capture the listed pages: ').finally(() => terminal.close());
  if (confirmation !== 'yes') throw new Error('CAPTURE_NOT_CONFIRMED');
  const archive = await captureArchive();
  const result = await runInstitutionCapture(input, confirmation, {
    fetch: (url, options) => safeRemoteFetch(url, { ...options, redirect: 'manual', totalTimeoutMs: 20_000 }),
    save: archive.save,
    wait: sleep,
    now: () => new Date(),
  });
  await writeFile(join(archive.directory, 'result.json'), JSON.stringify(result, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ directory: archive.directory, requests: result.requests, gaps: result.gaps }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'INSTITUTION_CAPTURE_FAILED');
    process.exitCode = 1;
  });
}
