import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, describe, it, expect } from 'vitest';
import { sha256 } from '../lib/entities/discovery';
const directory = mkdtempSync(join(tmpdir(), 'organization-cli-'));
const script = resolve('scripts/prepare-organization-publication.ts');
const raw = 'Official Name: Example Mining Ltd\nRegistration No: 2024/123456/07\nEnterprise Type: Private Company';
writeFileSync(join(directory, 'company.txt'), raw);
writeFileSync(join(directory, 'census.json'), '[]');
const manifest = { version: 'organization-input-v1', censusPath: 'census.json', censusSha256: sha256('[]'), captures: [{ kind: 'cipc_record', path: 'company.txt',
            sourceUrl: 'https://www.cipc.co.za/fixture-record', sourceSha256: sha256(raw), retrievedAt: new Date(Date.now() - 1000).toISOString() }] };
writeFileSync(join(directory, 'input.json'), JSON.stringify(manifest));
const cli = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', script, ...args], { encoding: 'utf8', timeout: 30000 });
afterAll(() => rmSync(directory, { recursive: true, force: true }));
describe('organization publication CLI through actual subprocesses', () => {
    it('prepares and reconstructs a complete publication with no database access', () => {
        const output = join(directory, 'valid'), prepared = cli('prepare', '--manifest', join(directory, 'input.json'), '--out', output);
        expect(prepared.status, prepared.stderr).toBe(0);
        expect(JSON.parse(prepared.stdout)).toMatchObject({ status: 'prepared', identities: 1, productionWrites: 0 });
        const verified = cli('verify', '--dir', output);
        expect(verified.status, verified.stderr).toBe(0);
        expect(JSON.parse(verified.stdout).status).toBe('verified');
    });
    it('rejects source hash drift before producing a package', () => {
        const input = join(directory, 'bad-input.json'), output = join(directory, 'bad-source');
        writeFileSync(input, JSON.stringify({ ...manifest, captures: [{ ...manifest.captures[0], sourceSha256: 'f'.repeat(64) }] }));
        const result = cli('prepare', '--manifest', input, '--out', output);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('INPUT_HASH_MISMATCH');
        expect(existsSync(output)).toBe(false);
    });
    it('rejects a rehashed forged publication request', () => {
        const output = join(directory, 'tampered');
        expect(cli('prepare', '--manifest', join(directory, 'input.json'), '--out', output).status).toBe(0);
        const request = JSON.parse(readFileSync(join(output, 'request.json'), 'utf8'));
        request.corrections[0].newType = 'political_party';
        const altered = JSON.stringify(request);
        writeFileSync(join(output, 'request.json'), altered);
        const packageManifest = JSON.parse(readFileSync(join(output, 'manifest.json'), 'utf8'));
        packageManifest.files['request.json'] = sha256(altered);
        writeFileSync(join(output, 'manifest.json'), JSON.stringify(packageManifest));
        const result = cli('verify', '--dir', output);
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('PUBLICATION_RECONSTRUCTION_MISMATCH');
    });
    it('refuses overwrite and invalid arguments', () => {
        expect(cli('prepare', '--manifest', join(directory, 'input.json'), '--out', join(directory, 'valid')).stderr).toContain('OUTPUT_DIRECTORY_EXISTS');
        expect(cli('verify', '--dir', join(directory, 'valid'), '--url', 'https://production.test').status).toBe(1);
        expect(cli('execute', '--dir', join(directory, 'valid'), '--container', 'production', '--database', 'production').stderr).toContain('OWNED_LOCAL_TARGET_REQUIRED');
    });
});
