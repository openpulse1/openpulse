#!/usr/bin/env tsx
/** Offline preparation and read-only database preflight. No publication command or automatic environment loading. */
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { sha256, stableJson } from '../lib/entities/discovery';
import { prepareAppointmentPublication, preflightAppointmentPublication, verifyAppointmentPublication } from '../lib/entities/appointment-publication';
import { createEntityEvidenceRepository } from '../lib/entities/repository';
import type { AppointmentCapture, AppointmentSources } from '../lib/entities/appointment-evidence-package';

const ROOT = resolve(__dirname, '..');
const IMPLEMENTATION_FILES = [
  'lib/entities/appointment-evidence-package.ts', 'lib/entities/appointment-publication.ts',
  'lib/entities/appointment-repository.ts', 'lib/entities/discovery.ts', 'lib/entities/connections.ts',
  'lib/entities/repository.ts', 'lib/entities/connectors/parliament.ts',
  'lib/entities/tenure-evidence.ts', 'lib/entities/tenure-passages.ts', 'lib/entities/current-corpus-evidence.ts',
  'lib/entities/identity-source.ts',
  'scripts/prepare-appointment-publication.ts', 'package-lock.json',
  'supabase/migrations/20261012053121_entity_register_evidence.sql',
  'supabase/migrations/20261013120000_entity_connections.sql',
  'supabase/migrations/20261013150000_entity_publication.sql',
  'supabase/migrations/20261014000605_entity_appointment_claims.sql',
];
const captureName = z.string().regex(/^[a-z0-9][a-z0-9-]{0,100}$/);
const selectionSchema = z.array(z.object({ biography: captureName, profile: captureName, members: captureName,
  ministers: captureName, parties: captureName.optional() }).strict()).min(1).max(10);

export function appointmentImplementationSha256() {
  return sha256(stableJson(IMPLEMENTATION_FILES.map(file => ({ file, sha256: sha256(readFileSync(join(ROOT, file), 'utf8')) }))));
}
function readBounded(file: string, maxBytes: number) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('INVALID_APPOINTMENT_INPUT_FILE');
  const bytes = readFileSync(file);
  if (bytes.length > maxBytes) throw new Error('INVALID_APPOINTMENT_INPUT_FILE');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
function sourcesFrom(captures: string, selection: string): AppointmentSources[] {
  const selections = selectionSchema.parse(JSON.parse(readBounded(selection, 32_768)));
  const metadataSchema = z.object({ sourceUrl: z.url(), sourceSha256: z.string().regex(/^[a-f0-9]{64}$/), retrievedAt: z.iso.datetime({ offset: true }) });
  const cache = new Map<string, AppointmentCapture>();
  const capture = (name: string): AppointmentCapture => {
    if (!cache.has(name)) cache.set(name, { ...metadataSchema.parse(JSON.parse(readBounded(join(captures, name + '.meta.json'), 4096))),
      raw: readBounded(join(captures, name + '.html'), 2_000_000) });
    return cache.get(name)!;
  };
  return selections.map(selection => ({ biography: capture(selection.biography), profile: capture(selection.profile),
    members: capture(selection.members), ministers: capture(selection.ministers), ...(selection.parties ? { parties: capture(selection.parties) } : {}) }));
}
function options(argv: string[]) {
  const command = !argv.length || argv[0].startsWith('--') ? 'verify' : argv.shift();
  const allowed = command === 'prepare' ? ['captures', 'selection', 'out'] : ['package'];
  if (!['prepare', 'verify', 'preflight'].includes(command ?? '')) throw new Error('INVALID_APPOINTMENT_COMMAND');
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index].slice(2); const value = argv[index + 1];
    if (!argv[index].startsWith('--') || !allowed.includes(key) || args.has(key) || !value || value.startsWith('--')) throw new Error('INVALID_APPOINTMENT_OPTION');
    args.set(key, value);
  }
  for (const name of allowed) if (!args.has(name)) throw new Error('MISSING_APPOINTMENT_OPTION:' + name);
  return { command, args };
}

/** Pin the database origin and allow only the reads required by the current identity repository. */
export function readOnlyAppointmentFetch(databaseUrl: string, transport: typeof fetch = fetch): typeof fetch {
  const database = new URL(databaseUrl);
  if (database.protocol !== 'https:' || database.pathname !== '/' || database.search || database.hash || database.username || database.password) {
    throw new Error('INVALID_APPOINTMENT_DATABASE_URL');
  }
  const reads = new Set(['/rest/v1/entity_authority_bindings', '/rest/v1/entity_appointment_claims', '/rest/v1/entity_register_versions']);
  const rpcs = new Set(['/rest/v1/rpc/find_entity_register_names', '/rest/v1/rpc/find_entity_canonical_identities',
    '/rest/v1/rpc/find_nonperson_entity_register_names', '/rest/v1/rpc/find_person_entity_register_names_result']);
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (url.origin !== database.origin || !((method === 'GET' && reads.has(url.pathname)) || (method === 'POST' && rpcs.has(url.pathname)))) {
      throw new Error('APPOINTMENT_PREFLIGHT_READ_ONLY');
    }
    return transport(input, { ...init, redirect: 'error' });
  };
}

export async function main(argv = process.argv.slice(2)) {
  const { command, args } = options([...argv]);
  const implementation = appointmentImplementationSha256();
  if (command === 'prepare') {
    const publication = prepareAppointmentPublication(sourcesFrom(resolve(args.get('captures')!), resolve(args.get('selection')!)), implementation);
    const fd = openSync(resolve(args.get('out')!), 'wx', 0o600);
    try { writeFileSync(fd, stableJson(publication) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
    console.log(stableJson({ status: 'prepared', packageSha256: publication.packageSha256, claims: publication.claims.length,
      expiresAt: publication.expiresAt, databaseWrites: 0, providerCalls: 0 }));
    return;
  }
  const publication = verifyAppointmentPublication(JSON.parse(readBounded(resolve(args.get('package')!), 10_000_000)), implementation);
  if (command === 'verify') {
    console.log(stableJson({ status: 'verified', packageSha256: publication.packageSha256, expiresAt: publication.expiresAt,
      claims: publication.claims.map(claim => ({ id: claim.packageSha256, name: claim.name, identityKey: claim.identityKey,
        title: claim.appointment.title, effectiveDate: claim.appointment.effectiveDate })), databaseWrites: 0, providerCalls: 0 }));
    return;
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('APPOINTMENT_PREFLIGHT_CONFIGURATION_REQUIRED');
  const db = createClient(url, key, { global: { fetch: readOnlyAppointmentFetch(url) }, auth: { persistSession: false, autoRefreshToken: false } });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const result = await preflightAppointmentPublication(db, createEntityEvidenceRepository(db), publication, implementation, Date.now(), controller.signal);
    console.log(stableJson({ status: result.ready ? 'ready' : 'blocked', ...result }));
    if (!result.ready) process.exitCode = 2;
  } finally { clearTimeout(timer); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    const message = error instanceof Error && /^APPOINTMENT_[A-Z_]+$/.test(error.message) ? error.message : 'APPOINTMENT_COMMAND_FAILED';
    console.error(message); process.exitCode = 1;
  });
}
