#!/usr/bin/env node
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { auditChunkSchema, auditSourceDates } from '../lib/knowledge/source-date-evidence';
import { z } from 'zod';

const MAX_BYTES = 16_000_000;
function loadInput(file: string) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('SOURCE_DATE_AUDIT_INPUT_SIZE');
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    let length = 0; let read: number;
    do { read = readSync(fd, bytes, length, bytes.length - length, null); length += read; } while (read && length < bytes.length);
    if (length > MAX_BYTES) throw new Error('SOURCE_DATE_AUDIT_INPUT_SIZE');
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
    return z.array(auditChunkSchema).max(5000).parse(Array.isArray(input) ? input : [input]);
  } finally { closeSync(fd); }
}
function main() {
  const { values, tokens } = parseArgs({ options: { file: { type: 'string' }, json: { type: 'boolean' } }, tokens: true });
  if (!values.file || tokens.filter(token => token.kind === 'option' && token.name === 'file').length !== 1) {
    throw new Error('Usage: audit-source-dates.ts --file chunks.json [--json]');
  }
  const result = auditSourceDates(loadInput(values.file));
  if (values.json) process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  else {
    process.stdout.write('Source date audit (offline; no database writes)\n');
    for (const row of result.results) {
      process.stdout.write([row.chunk_id ?? '(no id)', row.publication_date_state, row.publication_date ?? 'unknown', row.source_url].join('\t') + '\n');
      for (const warning of row.warnings) process.stdout.write('  ' + warning + '\n');
    }
    process.stdout.write(JSON.stringify({ total: result.total, resolved: result.resolved, unresolved: result.unresolved, conflicts: result.conflicts }) + '\n');
  }
  // Unknown dates are an ordinary audit result; contradictory dates require attention.
  process.exitCode = result.conflicts ? 2 : 0;
}
try { main(); } catch (error) {
  process.stderr.write('Source date audit failed: ' + (error instanceof Error ? error.message : 'invalid input') + '\n');
  process.exitCode = 1;
}
