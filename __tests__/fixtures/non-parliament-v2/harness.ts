import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { sha256 } from '@/lib/entities/non-parliament-evidence';

export const FIXTURES = resolve(__dirname);
export const NOW = Date.parse('2026-10-15T01:10:00Z');
export function copiedInputs() {
  const dir = mkdtempSync(join(tmpdir(), 'non-parliament-v2-'));
  cpSync(FIXTURES, dir, { recursive: true });
  return { dir, census: join(dir, 'canonical-entities.json'), manifest: join(dir, 'captures.json') };
}

export function updateReceipt(dir: string, key: string, mutate: (receipt: Record<string, unknown>) => void): void {
  const path = join(dir, `${key}.receipt.json`), receipt = JSON.parse(readFileSync(path, 'utf8'));
  mutate(receipt);
  writeFileSync(path, JSON.stringify(receipt, null, 2) + '\n');
  const manifestPath = join(dir, 'captures.json'), manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.sources.find((source: { key: string }) => source.key === key).receipt_sha256 = sha256(readFileSync(path));
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

export function updateCapture(dir: string, key: string, mutate: (text: string) => string): void {
  const path = join(dir, `${key}.html`);
  writeFileSync(path, mutate(readFileSync(path, 'utf8')));
  const bytes = readFileSync(path);
  updateReceipt(dir, key, receipt => { receipt.source_sha256 = sha256(bytes); receipt.bytes = bytes.length; });
  const manifestPath = join(dir, 'captures.json'), manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  manifest.sources.find((source: { key: string }) => source.key === key).html_sha256 = sha256(bytes);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
}

/** Only subprocess test inputs use simulated fresh receipt clocks; retained receipts remain unchanged. */
export function simulatedClock(dir: string): void {
  for (const key of ['npa-about', 'ipid-home', 'ipid-government', 'hawks-dpci', 'hawks-government']) {
    updateReceipt(dir, key, receipt => { receipt.retrieved_at = new Date(Date.now() - 1000).toISOString(); });
  }
}
