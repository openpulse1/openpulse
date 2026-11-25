#!/usr/bin/env tsx
import { readFileSync } from 'node:fs';
import { parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { reconcileParliamentRoster, ReviewedParliamentMatchError } from '../lib/entities/connectors/parliament-roster';

const [rosterFile, directoryFile, reviewedFile, ...extra] = process.argv.slice(2);
if (!rosterFile || !directoryFile || extra.length) {
  console.error('Usage: reconcile-parliament-roster <redacted-roster.json> <directory.html> [accepted-tier-A.json]');
  process.exitCode = 2;
} else {
  try {
    const roster: unknown = JSON.parse(readFileSync(rosterFile, 'utf8'));
    const directory = parseParliamentDirectory(readFileSync(directoryFile, 'utf8'));
    const reviewed: unknown = reviewedFile ? JSON.parse(readFileSync(reviewedFile, 'utf8')) : undefined;
    process.stdout.write(JSON.stringify(reconcileParliamentRoster(roster, directory, reviewed), null, 2) + '\n');
  } catch (error) {
    // The private lookup input may contain excluded fields. Never print validation values.
    console.error(error instanceof ReviewedParliamentMatchError ? error.code : 'PARLIAMENT_RECONCILIATION_FAILED');
    process.exitCode = 1;
  }
}
