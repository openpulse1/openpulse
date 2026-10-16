#!/usr/bin/env tsx
import { readFileSync, writeFileSync, statSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { sha256, stableJson } from '../lib/entities/discovery';
import { prepareOrganizationArchive, type OrganizationCapture } from '../lib/entities/organization-source';
import { buildOrganizationCollection, validateOrganizationCollection } from '../lib/entities/connectors/organizations';
import { prepareOrganizationPublication, publishOrganizations, type OrganizationPublicationTransport } from '../lib/entities/organization-publication';
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const sourceManifest = z.object({ version: z.literal('organization-input-v1'), censusPath: z.string().min(1), censusSha256: digest,
    captures: z.array(z.object({ kind: z.enum(['parliament_parties', 'cipc_record', 'mdb_record', 'government_record']), path: z.string().min(1),
        sourceUrl: z.url(), sourceSha256: digest, retrievedAt: z.iso.datetime({ offset: true }) }).strict()).min(1).max(50) }).strict();
const implementationFiles = ['lib/entities/organization-source.ts', 'lib/entities/general-entity-evidence.ts', 'lib/entities/connectors/parliament-parties.ts',
    'lib/entities/connectors/organizations.ts', 'lib/entities/organization-publication.ts', 'lib/entities/institution-adapter.ts',
    'lib/entities/connections.ts', 'lib/entities/discovery.ts', 'lib/entities/identity-source.ts',
    'supabase/migrations/20261016074836_organization_identity_publication.sql', 'scripts/prepare-organization-publication.ts'];
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
function implementations() { return Object.fromEntries(implementationFiles.map(path => [path, sha256(readFileSync(join(root, path), 'utf8'))])); }
function readBounded(path: string, max = 32000000) { if (statSync(path).size > max) {
    throw new Error('PUBLICATION_INPUT_TOO_LARGE');
} return readFileSync(path, 'utf8'); }
function checkedFile(path: string, expected: string, max: number) { const raw = readBounded(path, max); if (sha256(raw) !== expected) {
    throw new Error('INPUT_HASH_MISMATCH');
} return raw; }
function parseOptions(argv: string[]) {
    const command = argv[0];
    if (!['prepare', 'verify', 'execute', 'recover'].includes(command))
        throw new Error('USAGE: prepare-organization-publication <prepare|verify|execute|recover> [options]');
    const required = command === 'prepare' ? ['manifest', 'out'] : command === 'verify' ? ['dir'] : command === 'execute' ? ['dir', 'container', 'database'] : ['hash', 'container', 'database'];
    const options = new Map<string, string>();
    for (let index = 1; index < argv.length; index += 2) {
        const key = argv[index]?.slice(2), value = argv[index + 1];
        if (!argv[index]?.startsWith('--') || !required.includes(key) || options.has(key) || !value || value.startsWith('--'))
            throw new Error('INVALID_CLI_OPTION');
        options.set(key, value);
    }
    if (required.some(key => !options.has(key)))
        throw new Error('MISSING_CLI_OPTION');
    return { command, options };
}
export function loadOrganizationPublication(directory: string, now = Date.now()) {
    const manifest = JSON.parse(readBounded(join(directory, 'manifest.json')));
    if (manifest.version !== 'organization-files-v1' || !Number.isFinite(Date.parse(manifest.preparedAt)) || Date.parse(manifest.preparedAt) > now
        || stableJson(manifest.implementationHashes) !== stableJson(implementations()))
        throw new Error('PUBLICATION_IMPLEMENTATION_CHANGED');
    const collection = validateOrganizationCollection(JSON.parse(checkedFile(join(directory, 'collection.json'), manifest.files?.['collection.json'], 16000000)), now);
    const request = prepareOrganizationPublication(collection, now);
    const stored = JSON.parse(checkedFile(join(directory, 'request.json'), manifest.files?.['request.json'], 32000000));
    if (stableJson(request) !== stableJson(stored) || manifest.publicationHash !== request.publicationHash)
        throw new Error('PUBLICATION_RECONSTRUCTION_MISMATCH');
    return { collection, request };
}
function docker(args: string[], input?: string) {
    const result = spawnSync('/usr/bin/docker', ['--host', 'unix:///var/run/docker.sock', ...args], { input, encoding: 'utf8', timeout: 120000, maxBuffer: 32000000,
        env: { PATH: '/usr/bin:/bin', NODE_ENV: 'test' } });
    if (result.error || result.status !== 0) {
        throw new Error('LOCAL_PUBLICATION_FAILED', { cause: result.stderr });
    }
    return result.stdout.trim();
}
function localTransport(container: string, database: string) {
    if (!/^openpulse-entity-lead-[a-z0-9-]+$/.test(container) || !/^acceptance_[a-f0-9]{32}$/.test(database))
        throw new Error('OWNED_LOCAL_TARGET_REQUIRED');
    const info = z.array(z.object({ Id: digest, HostConfig: z.object({ NetworkMode: z.literal('none'), Binds: z.null().or(z.array(z.string()).length(0)) }),
        Mounts: z.array(z.object({ Type: z.literal('tmpfs') })) })).length(1).parse(JSON.parse(docker(['inspect', container])))[0];
    const invoke = (name: 'publish_organization_identities' | 'get_publication_receipt', value: unknown) => {
        const encoded = JSON.stringify(value);
        let delimiter: string;
        do {
            delimiter = '$organization_' + randomUUID().replaceAll('-', '') + '$';
        } while (encoded.includes(delimiter));
        const sql = name === 'get_publication_receipt' ? `${delimiter}${digest.parse(value)}${delimiter}::text` : `${delimiter}${encoded}${delimiter}::jsonb`;
        const output = docker(['exec', '-i', info.Id, 'psql', '-X', '-U', 'postgres', '-d', database, '-qAt', '-v', 'ON_ERROR_STOP=1'], `set role service_role;set statement_timeout='90s';set lock_timeout='10s';select public.${name}(${sql});`);
        return output ? JSON.parse(output) : null;
    };
    const transport: OrganizationPublicationTransport = { async rpc(name, args) { return { data: invoke(name, args.p_request), error: null }; } };
    return { transport, recover: (hash: string) => invoke('get_publication_receipt', hash) };
}
export async function main(argv = process.argv.slice(2)) {
    const { command, options } = parseOptions(argv);
    if (command === 'prepare') {
        const manifestPath = resolve(options.get('manifest')!), base = dirname(manifestPath), input = sourceManifest.parse(JSON.parse(readBounded(manifestPath)));
        const census = JSON.parse(checkedFile(resolve(base, input.censusPath), input.censusSha256, 8000000));
        const captures: OrganizationCapture[] = input.captures.map(({ path, ...capture }) => ({ ...capture, raw: checkedFile(resolve(base, path), capture.sourceSha256, 2000000) }));
        const now = Date.now(), collection = buildOrganizationCollection(prepareOrganizationArchive(captures, census, now), now), request = prepareOrganizationPublication(collection, now);
        const output = resolve(options.get('out')!);
        if (existsSync(output))
            throw new Error('OUTPUT_DIRECTORY_EXISTS');
        const files = { 'collection.json': stableJson(collection) + '\n', 'request.json': stableJson(request) + '\n' };
        const manifest = { version: 'organization-files-v1', preparedAt: new Date(now).toISOString(), publicationHash: request.publicationHash,
            implementationHashes: implementations(), files: Object.fromEntries(Object.entries(files).map(([path, raw]) => [path, sha256(raw)])),
            identities: collection.snapshot.records.length, deferrals: JSON.parse(collection.raw).deferrals, productionWrites: 0 };
        mkdirSync(output, { recursive: true });
        for (const [path, raw] of Object.entries(files))
            writeFileSync(join(output, path), raw, { flag: 'wx' });
        writeFileSync(join(output, 'manifest.json'), stableJson(manifest) + '\n', { flag: 'wx' });
        console.log(stableJson({ status: 'prepared', directory: output, publicationHash: request.publicationHash, identities: manifest.identities, deferrals: manifest.deferrals, productionWrites: 0 }));
        return;
    }
    if (command === 'recover') {
        const receipt = localTransport(options.get('container')!, options.get('database')!).recover(options.get('hash')!);
        if (!receipt) {
            throw new Error('PUBLICATION_RECEIPT_NOT_FOUND');
        }
        console.log(stableJson({ status: 'recovered_locally', receipt, productionWrites: 0 }));
        return;
    }
    const { collection, request } = loadOrganizationPublication(resolve(options.get('dir')!));
    if (command === 'verify') {
        console.log(stableJson({ status: 'verified', publicationHash: request.publicationHash, identities: collection.snapshot.records.length, productionWrites: 0 }));
        return;
    }
    const receipt = await publishOrganizations(localTransport(options.get('container')!, options.get('database')!).transport, collection);
    console.log(stableJson({ status: receipt.replayed ? 'replayed_locally' : 'published_locally', receipt, productionWrites: 0 }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
    main().catch(error => { console.error(error instanceof Error ? error.message : 'PUBLICATION_FAILED'); process.exitCode = 1; });
