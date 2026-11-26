#!/usr/bin/env tsx
import { readFileSync } from 'node:fs';
import { parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { reconcileParliamentRoster, ReviewedParliamentMatchError } from '../lib/entities/connectors/parliament-roster';

const [rosterFile, directoryFile, ...reviewedFiles] = process.argv.slice(2);
if (!rosterFile || !directoryFile) {
  console.error('Usage: reconcile-parliament-roster <redacted-roster.json> <directory.html> [reviewed-matches.json ...]');
  process.exitCode = 2;
} else {
  try {
    const roster: unknown = JSON.parse(readFileSync(rosterFile, 'utf8'));
    const directory = parseParliamentDirectory(readFileSync(directoryFile, 'utf8'));
    const reviewed: unknown[] = reviewedFiles.map(file => JSON.parse(readFileSync(file, 'utf8')));
    process.stdout.write(JSON.stringify(reconcileParliamentRoster(roster, directory, reviewed), null, 2) + '\n');
  } catch (error) {
    // The private lookup input may contain excluded fields. Never print validation values.
    console.error(error instanceof ReviewedParliamentMatchError ? error.code : 'PARLIAMENT_RECONCILIATION_FAILED');
    process.exitCode = 1;
  }
}
