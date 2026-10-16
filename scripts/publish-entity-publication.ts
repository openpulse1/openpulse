#!/usr/bin/env tsx
/** Verification is the default. Execution and recovery require an explicitly owned, networkless test container. */
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { stableJson } from '../lib/entities/discovery';
import { buildPublicationRequest, type PublicationTransport } from '../lib/entities/publication-publisher';
import { createPublicationPublisher } from '../lib/entities/publication-repository';
import { loadVerifiedPublication, publicationImplementationSha256 } from './prepare-entity-publication';

function options(argv: string[]) {
  const command = argv[0]?.startsWith('--') || !argv.length ? 'verify' : argv.shift();
  if (!['verify', 'execute', 'recover'].includes(command ?? '')) throw new Error('INVALID_PUBLICATION_COMMAND');
  let allowed = ['dir'];
  if (command === 'execute') allowed = ['dir', 'container', 'database'];
  if (command === 'recover') allowed = ['hash', 'container', 'database'];
  const args = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index].slice(2); const value = argv[index + 1];
    if (!argv[index].startsWith('--') || !allowed.includes(key) || args.has(key) || !value || value.startsWith('--')) throw new Error('INVALID_CLI_OPTION');
    args.set(key, value);
  }
  for (const key of allowed) if (!args.has(key)) throw new Error(`REQUIRED_OPTION:${key}`);
  return { command, args };
}

function docker(args: string[], input?: string) {
  const result = spawnSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args],
    { input, env: { PATH: '/usr/bin:/bin', NODE_ENV: 'test' }, encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error('LOCAL_DATABASE_COMMAND_FAILED', { cause: result.error ?? result.stderr });
  return result.stdout.trim();
}

export function localPublicationTransport(container: string, database: string): PublicationTransport {
  if (!/^openpulse-entity-publication-test-[a-z0-9-]+$/.test(container)
    || !/^publication_[a-z0-9_]+$/.test(database)) throw new Error('EXPLICIT_LOCAL_TEST_TARGET_REQUIRED');
  const info = z.array(z.object({ Id: z.string().regex(/^[a-f0-9]{64}$/),
    HostConfig: z.object({ NetworkMode: z.literal('none'), Binds: z.null().or(z.array(z.string()).length(0)) }),
    Config: z.object({ Labels: z.record(z.string(), z.string()) }),
    Mounts: z.array(z.object({ Type: z.literal('tmpfs') })),
  })).length(1).parse(JSON.parse(docker(['inspect', container])))[0];
  if (info.Config.Labels['openpulse.entity-publication-test'] !== 'true') throw new Error('OWNED_TEST_CONTAINER_REQUIRED');
  // Pin the inspected container ID, so a later name replacement cannot redirect execution.
  return { async rpc(name, args) {
    let value: unknown;
    let sqlType: string;
    if (name === 'publish_entity_publication') { value = args.p_request; sqlType = 'jsonb'; }
    else if (name === 'get_publication_receipt') { value = args.p_publication_hash; sqlType = 'text'; }
    else throw new Error('UNSUPPORTED_PUBLICATION_RPC');
    const encoded = sqlType === 'jsonb' ? JSON.stringify(value) : z.string().regex(/^[a-f0-9]{64}$/).parse(value);
    let delimiter: string;
    do { delimiter = '$publication_' + randomUUID().replaceAll('-', '') + '$'; } while (encoded.includes(delimiter));
    const statement = `set role service_role; set statement_timeout='90s'; set lock_timeout='10s'; select public.${name}(${delimiter}${encoded}${delimiter}::${sqlType});`;
    try {
      const output = docker(['exec', '-i', info.Id, 'psql', '-X', '-U', 'postgres', '-d', database, '-qAt', '-v', 'ON_ERROR_STOP=1'], statement);
      return { data: output ? JSON.parse(output) : null, error: null };
    } catch (error) {
      if (error instanceof Error && typeof error.cause === 'string') return { data: null, error: { message: error.cause } };
      throw error;
    }
  } };
}

export async function main(argv = process.argv.slice(2)) {
  const { command, args } = options([...argv]);
  if (command === 'recover') {
    const publisher = createPublicationPublisher(localPublicationTransport(args.get('container')!, args.get('database')!));
    const receipt = await publisher.recover(args.get('hash')!);
    if (!receipt) throw new Error('PUBLICATION_RECEIPT_NOT_FOUND');
    console.log(stableJson({ status: 'recovered', receipt, productionWrites: 0 }));
    return;
  }
  const proof = loadVerifiedPublication(resolve(args.get('dir')!));
  const implementation = publicationImplementationSha256();
  if (command === 'verify') {
    const request = buildPublicationRequest(proof, implementation);
    console.log(stableJson({ status: 'verified', publicationHash: request.publicationHash,
      outputs: request.manifest.outputs, productionWrites: 0 }));
    return;
  }
  const publisher = createPublicationPublisher(localPublicationTransport(args.get('container')!, args.get('database')!));
  const receipt = await publisher.execute(proof, implementation);
  console.log(stableJson({ status: receipt.replayed ? 'replayed' : 'published_locally', receipt, productionWrites: 0 }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : 'PUBLICATION_FAILED'); process.exitCode = 1; });
}
