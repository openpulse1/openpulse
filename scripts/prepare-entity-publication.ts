#!/usr/bin/env tsx
/** Offline preparation only. All input bytes are bounded; checkpoints record durable output prefixes.
 * --limit bounds observations for this invocation. Exit 2 means resume is required; no final manifest exists.
 * --offset may only confirm the saved checkpoint cursor, never skip unaccounted input records.
 */
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { sha256, stableJson } from '../lib/entities/discovery';
import { captureMetadataSchema, createPublicationContext, createPublicationManifest, preparePublication, processPublicationObservations,
  publicationArtifact, publicationArtifactSchema, publicationHash, serializeJsonl, verifyPublicationFiles,
  PUBLICATION_FILES, PUBLICATION_VERSION, type PublicationArtifacts, type PublicationContext,
  type PublicationFile, type PublicationInput } from '../lib/entities/publication-package';

const ROOT = resolve(__dirname, '..');
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const IMPLEMENTATION_FILES = [
  'lib/entities/publication-package.ts', 'scripts/prepare-entity-publication.ts', 'lib/entities/discovery.ts',
  'lib/entities/connections.ts', 'lib/entities/observations.ts', 'lib/entities/connectors/parliament.ts',
  'lib/entities/corpus-discovery.ts', 'lib/entities/current-observation.ts', 'lib/entities/evidence.ts',
  'lib/entities/tenure-evidence.ts', 'lib/entities/appointment-evidence-package.ts', 'lib/entities/identity-source.ts',
  'lib/ai/entity-name-matcher.ts', 'package-lock.json',
];
const locationsSchema = z.object({ captures: z.string(), entities: z.string(), observations: z.string().nullable(), sources: z.string().nullable() }).strict();
const checkpointBodySchema = z.object({
  version: z.literal('entity-publication-checkpoint-v2'), inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
  implementationSha256: z.string().regex(/^[a-f0-9]{64}$/), evaluatedAt: z.number().int().nonnegative(),
  phase: z.enum(['processing', 'complete']), nextObservation: z.number().int().min(0).max(50_000),
  totalObservations: z.number().int().min(0).max(50_000), locations: locationsSchema,
  files: z.record(z.enum(PUBLICATION_FILES), publicationArtifactSchema), publicationHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(),
}).strict().refine(value => value.nextObservation <= value.totalObservations
  && (value.phase !== 'complete' || (value.nextObservation === value.totalObservations && value.publicationHash !== null)), 'INVALID_CHECKPOINT_PROGRESS');
type Checkpoint = z.infer<typeof checkpointBodySchema>;
type Locations = z.infer<typeof locationsSchema>;
interface Writer { fd: number; hash: Hash; bytes: number; rows: number }

export function publicationImplementationSha256() {
  return sha256(stableJson(IMPLEMENTATION_FILES.map(file => ({ file, sha256: sha256(readFileSync(join(ROOT, file), 'utf8')) }))));
}

function readBounded(path: string, maxBytes = MAX_FILE_BYTES): string {
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error('INPUT_FILE_TOO_LARGE_OR_NOT_REGULAR');
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes) throw new Error('INPUT_FILE_TOO_LARGE_OR_NOT_REGULAR');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function readJsonl(raw: string): unknown[] {
  if (raw && !raw.endsWith('\n')) throw new Error('TRUNCATED_INPUT_JSONL');
  if (!raw) return [];
  const lines = raw.slice(0, -1).split('\n');
  if (lines.length > 50_000 || lines.some(line => !line)) throw new Error('INVALID_INPUT_JSONL');
  return lines.map(line => JSON.parse(line));
}

function loadInput(locations: Locations): PublicationInput {
  const inputFiles: PublicationInput['inputFiles'] = [];
  let totalBytes = 0;
  const read = (path: string, label: string, bound = MAX_FILE_BYTES) => {
    const raw = readBounded(path, bound);
    const bytes = Buffer.byteLength(raw);
    totalBytes += bytes;
    if (totalBytes > MAX_FILE_BYTES) throw new Error('TOTAL_INPUT_BYTES_EXCEEDED');
    inputFiles.push({ label, sha256: sha256(raw), bytes });
    return raw;
  };
  const names = readdirSync(locations.captures).sort();
  const html = names.filter(file => file.endsWith('.html'));
  if (!html.length || html.length > 10) throw new Error('INVALID_CAPTURE_COUNT');
  if (names.some(file => file.endsWith('.meta.json') && !html.includes(file.replace(/\.meta\.json$/, '.html')))) {
    throw new Error('ORPHAN_CAPTURE_METADATA');
  }
  const registerCaptures = html.map(file => {
    const metadataName = file.replace(/\.html$/, '.meta.json');
    if (!names.includes(metadataName)) throw new Error('CAPTURE_METADATA_REQUIRED');
    const raw = read(join(locations.captures, file), `captures/${file}`, 2_000_000);
    const metadata = captureMetadataSchema.parse(JSON.parse(read(join(locations.captures, metadataName), `captures/${metadataName}`, 4096)));
    return { ...metadata, raw };
  });
  return {
    registerCaptures, canonicalEntities: JSON.parse(read(locations.entities, 'canonicalEntities')),
    observations: locations.observations ? readJsonl(read(locations.observations, 'observations')) : [],
    sourceRecords: locations.sources ? readJsonl(read(locations.sources, 'sourceRecords')) as PublicationInput['sourceRecords'] : [],
    inputFiles, implementationSha256: publicationImplementationSha256(),
    policy: { registerId: 'za-parliament-members', maxAgeDays: 7, enabled: true },
  };
}

function parseArgs(argv: string[]) {
  const command = argv[0];
  if (command !== 'prepare' && command !== 'verify') throw new Error('USAGE: prepare-entity-publication <prepare|verify> --out DIR');
  const allowed = command === 'prepare' ? ['captures', 'entities', 'observations', 'sources', 'out', 'limit', 'offset', 'batch-size', 'checkpoint'] : ['out'];
  const args = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const key = argv[index].slice(2);
    const value = argv[index + 1];
    if (!argv[index].startsWith('--') || !allowed.includes(key) || args.has(key)
      || !value || value.startsWith('--')) throw new Error('INVALID_CLI_OPTION');
    args.set(key, value);
  }
  if (!args.has('out')) throw new Error('--out is required');
  return { command, args };
}

function integerOption(args: Map<string, string>, name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = args.get(name);
  if (raw === undefined) return fallback;
  if (!/^(0|[1-9]\d*)$/.test(raw)) throw new Error(`INVALID_${name.toUpperCase()}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error(`INVALID_${name.toUpperCase()}`);
  return value;
}

function assertRegular(path: string) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('OUTPUT_FILE_NOT_REGULAR');
}

function readCheckpoint(path: string): Checkpoint {
  assertRegular(path);
  const saved = z.object({ body: checkpointBodySchema, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict().parse(JSON.parse(readBounded(path, 32_768)));
  if (sha256(stableJson(saved.body)) !== saved.sha256) throw new Error('CHECKPOINT_HASH_MISMATCH');
  return saved.body;
}

function atomicFile(path: string, content: string) {
  if (existsSync(path)) assertRegular(path);
  const tmp = join(dirname(path), `.publication-${randomUUID()}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  const directory = openSync(dirname(path), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function writeCheckpoint(path: string, body: Checkpoint) {
  const checked = checkpointBodySchema.parse(body);
  atomicFile(path, stableJson({ body: checked, sha256: sha256(stableJson(checked)) }) + '\n');
}

function writerState(writers: Map<PublicationFile, Writer>): PublicationArtifacts {
  return Object.fromEntries(PUBLICATION_FILES.map(file => {
    const writer = writers.get(file)!;
    return [file, { sha256: writer.hash.copy().digest('hex'), bytes: writer.bytes, rows: writer.rows }];
  })) as PublicationArtifacts;
}

function appendRows(writer: Writer, rows: readonly unknown[]) {
  if (!rows.length) return;
  const content = serializeJsonl(rows);
  writeFileSync(writer.fd, content, { encoding: 'utf8' });
  writer.hash.update(content);
  writer.bytes += Buffer.byteLength(content);
  writer.rows += rows.length;
}

function initialWriters(out: string, context: PublicationContext) {
  const writers = new Map<PublicationFile, Writer>();
  try {
    for (const file of PUBLICATION_FILES) writers.set(file, { fd: openSync(join(out, file), 'wx', 0o600), hash: createHash('sha256'), bytes: 0, rows: 0 });
    appendRows(writers.get('catalog.jsonl')!, context.catalog);
    appendRows(writers.get('bindings.jsonl')!, context.bindings);
    appendRows(writers.get('deferrals.jsonl')!, context.deferrals);
    return writers;
  } catch (error) { for (const writer of writers.values()) { closeSync(writer.fd); } throw error; }
}

function checkpointPrefixes(out: string, checkpoint: Checkpoint) {
  const prefixes = new Map<PublicationFile, Buffer>();
  for (const file of PUBLICATION_FILES) {
    assertRegular(join(out, file));
    const bytes = readFileSync(join(out, file));
    if (bytes.length > MAX_FILE_BYTES || bytes.length < checkpoint.files[file].bytes) throw new Error('CHECKPOINT_OUTPUT_MISMATCH');
    const prefix = bytes.subarray(0, checkpoint.files[file].bytes);
    const content = new TextDecoder('utf-8', { fatal: true }).decode(prefix);
    const rows = content === '' ? 0 : content.split('\n').length - 1;
    if ((content && !content.endsWith('\n'))
      || stableJson(publicationArtifact(content, rows)) !== stableJson(checkpoint.files[file])) throw new Error('CHECKPOINT_OUTPUT_MISMATCH');
    prefixes.set(file, prefix);
  }
  return prefixes;
}

function resumeWriters(out: string, checkpoint: Checkpoint, context: PublicationContext) {
  const prefixes = checkpointPrefixes(out, checkpoint);
  if (checkpoint.files['connections.jsonl'].rows + checkpoint.files['deferrals.jsonl'].rows - context.deferrals.length
    !== checkpoint.nextObservation) throw new Error('CHECKPOINT_PROGRESS_MISMATCH');
  if (prefixes.get('catalog.jsonl')!.toString('utf8') !== serializeJsonl(context.catalog)
    || prefixes.get('bindings.jsonl')!.toString('utf8') !== serializeJsonl(context.bindings)) throw new Error('CHECKPOINT_PLAN_MISMATCH');
  const writers = new Map<PublicationFile, Writer>();
  try {
    for (const file of PUBLICATION_FILES) {
      const prefix = prefixes.get(file)!;
      const fd = openSync(join(out, file), 'a');
      writers.set(file, { fd, hash: createHash('sha256').update(prefix), bytes: prefix.length, rows: checkpoint.files[file].rows });
      ftruncateSync(fd, prefix.length);
    }
    // Incomplete completion markers may remain after a crash. The checkpoint owns these files.
    for (const file of ['manifest.json', 'publication.hash']) {
      const path = join(out, file);
      if (existsSync(path)) { assertRegular(path); unlinkSync(path); }
    }
    return writers;
  } catch (error) { for (const writer of writers.values()) { closeSync(writer.fd); } throw error; }
}

function locationsFor(args: Map<string, string>): Locations {
  if (!args.has('entities') || !args.has('captures')) throw new Error('--captures and --entities are required');
  return { captures: resolve(args.get('captures')!), entities: resolve(args.get('entities')!),
    observations: args.has('observations') ? resolve(args.get('observations')!) : null,
    sources: args.has('sources') ? resolve(args.get('sources')!) : null };
}

function frozenCheckpoint(out: string, checkpointPath: string, args: Map<string, string>, input: PublicationInput, locations: Locations) {
  if (resolve(args.get('checkpoint') ?? checkpointPath) !== checkpointPath) throw new Error('CHECKPOINT_LOCATION_MISMATCH');
  if (!existsSync(out)) {
    if (args.has('checkpoint')) throw new Error('CHECKPOINT_NOT_FOUND');
    if (integerOption(args, 'offset', 0, 0, 50_000) !== 0) throw new Error('OFFSET_REQUIRES_CHECKPOINT');
    return { context: createPublicationContext(input), checkpoint: null };
  }
  const stat = lstatSync(out);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('OUTPUT_DIRECTORY_NOT_REGULAR');
  if (!args.has('checkpoint')) throw new Error('OUTPUT_EXISTS_RESUME_REQUIRED');
  const checkpoint = readCheckpoint(checkpointPath);
  if (stableJson(checkpoint.locations) !== stableJson(locations)) throw new Error('CHECKPOINT_INPUT_LOCATION_CHANGED');
  if (checkpoint.implementationSha256 !== input.implementationSha256) throw new Error('CHECKPOINT_IMPLEMENTATION_CHANGED');
  const context = createPublicationContext(input, checkpoint.evaluatedAt);
  if (context.inputSha256 !== checkpoint.inputSha256 || input.observations.length !== checkpoint.totalObservations) throw new Error('CHECKPOINT_INPUT_CHANGED');
  if (Date.parse(context.expiry) <= Date.now()) throw new Error('CHECKPOINT_EXPIRED');
  if (integerOption(args, 'offset', checkpoint.nextObservation, 0, 50_000) !== checkpoint.nextObservation) throw new Error('CHECKPOINT_OFFSET_MISMATCH');
  return { context, checkpoint };
}

export function loadVerifiedPublication(out: string) {
  const stat = lstatSync(out);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('OUTPUT_DIRECTORY_NOT_REGULAR');
  const checkpoint = readCheckpoint(join(out, 'checkpoint.json'));
  if (checkpoint.phase !== 'complete') throw new Error('PUBLICATION_INCOMPLETE');
  const files = new Map<string, string>();
  for (const file of [...PUBLICATION_FILES, 'manifest.json', 'publication.hash']) {
    const path = join(out, file);
    assertRegular(path);
    files.set(file, readBounded(path));
  }
  const result = verifyPublicationFiles(files, publicationImplementationSha256());
  if (checkpoint.inputSha256 !== result.manifest.inputSha256 || checkpoint.publicationHash + '\n' !== files.get('publication.hash')
    || stableJson(checkpoint.files) !== stableJson(result.manifest.outputs.files)) throw new Error('CHECKPOINT_PUBLICATION_MISMATCH');
  const current = loadInput(checkpoint.locations);
  const expected = preparePublication(current, checkpoint.evaluatedAt);
  if (expected.manifest.inputSha256 !== checkpoint.inputSha256) throw new Error('PUBLICATION_INPUT_CHANGED');
  if (publicationHash(expected) !== checkpoint.publicationHash) throw new Error('PUBLICATION_PROOF_MISMATCH');
  return { result, input: current, files };
}

function verifyOutput(out: string) { return loadVerifiedPublication(out).result; }

async function processBatches(out: string, path: string, context: PublicationContext, saved: Checkpoint | null,
  locations: Locations, args: Map<string, string>) {
  const batchSize = integerOption(args, 'batch-size', 250, 1, 500);
  const invocationLimit = integerOption(args, 'limit', 50_000, 1, 50_000);
  const writers = saved ? resumeWriters(out, saved, context) : initialWriters(out, context);
  let next = saved?.nextObservation ?? 0;
  const stop = Math.min(context.input.observations.length, next + invocationLimit);
  const checkpoint = (phase: Checkpoint['phase'], hash: string | null = null): Checkpoint => ({
    version: 'entity-publication-checkpoint-v2', inputSha256: context.inputSha256,
    implementationSha256: context.input.implementationSha256, evaluatedAt: context.now, phase,
    nextObservation: next, totalObservations: context.input.observations.length,
    locations, files: writerState(writers), publicationHash: hash,
  });
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const save = () => { for (const writer of writers.values()) { fsyncSync(writer.fd); } writeCheckpoint(path, checkpoint('processing')); };
  try {
    save();
    console.error(`CHECKPOINT ${next}/${context.input.observations.length}`);
    while (next < stop && !interrupted) {
      await new Promise<void>(ready => setImmediate(ready));
      if (interrupted) break;
      const size = Math.min(batchSize, stop - next);
      const result = processPublicationObservations(context, next, size);
      appendRows(writers.get('connections.jsonl')!, result.connections);
      appendRows(writers.get('deferrals.jsonl')!, result.deferrals);
      next += size;
      save();
      console.error(`CHECKPOINT ${next}/${context.input.observations.length}`);
    }
    if (next < context.input.observations.length || interrupted) {
      console.log(stableJson({ status: 'incomplete', nextObservation: next, totalObservations: context.input.observations.length, checkpoint: path }));
      return 2;
    }
    const artifacts = writerState(writers);
    const manifest = createPublicationManifest(context, artifacts);
    const hash = sha256(stableJson({ manifest, artifacts }));
    atomicFile(join(out, 'manifest.json'), stableJson(manifest) + '\n');
    atomicFile(join(out, 'publication.hash'), hash + '\n');
    writeCheckpoint(path, checkpoint('complete', hash));
    console.log(stableJson({ status: 'complete', publicationHash: hash, outputs: manifest.outputs,
      peakRssBytes: process.resourceUsage().maxRSS * 1024, productionWrites: 0, providerCalls: 0 }));
    return 0;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    for (const writer of writers.values()) closeSync(writer.fd);
  }
}

async function prepare(args: Map<string, string>) {
  const out = resolve(args.get('out')!);
  const checkpointPath = join(out, 'checkpoint.json');
  const locations = locationsFor(args);
  const input = loadInput(locations);
  // Validate all numeric flags before creating or recovering any output.
  integerOption(args, 'batch-size', 250, 1, 500);
  integerOption(args, 'limit', 50_000, 1, 50_000);
  const { context, checkpoint } = frozenCheckpoint(out, checkpointPath, args, input, locations);
  if (checkpoint?.phase === 'complete') {
    const result = verifyOutput(out);
    console.log(stableJson({ status: 'complete', replay: true, publicationHash: checkpoint.publicationHash, outputs: result.manifest.outputs }));
    return 0;
  }
  if (!checkpoint) mkdirSync(out, { recursive: false, mode: 0o700 });
  return processBatches(out, checkpointPath, context, checkpoint, locations, args);
}

async function main() {
  const { command, args } = parseArgs(process.argv.slice(2));
  if (command === 'prepare') process.exitCode = await prepare(args);
  else {
    const result = verifyOutput(resolve(args.get('out')!));
    console.log(stableJson({ status: 'verified', version: PUBLICATION_VERSION, outputs: result.manifest.outputs,
      clientPublicationEligible: false, productionWrites: 0, providerCalls: 0 }));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(`FATAL: ${error instanceof Error ? error.message : 'PREPARATION_FAILED'}`); process.exitCode = 1; });
}
