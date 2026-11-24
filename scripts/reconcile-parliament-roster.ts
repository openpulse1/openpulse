#!/usr/bin/env tsx
import { readFileSync } from 'node:fs';
import { parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { reconcileParliamentRoster } from '../lib/entities/connectors/parliament-roster';

const [rosterFile, directoryFile, ...extra] = process.argv.slice(2);
if (!rosterFile || !directoryFile || extra.length) {
  console.error('Usage: reconcile-parliament-roster <redacted-roster.json> <directory.html>');
  process.exitCode = 2;
} else {
  try {
    const roster: unknown = JSON.parse(readFileSync(rosterFile, 'utf8'));
    const directory = parseParliamentDirectory(readFileSync(directoryFile, 'utf8'));
    process.stdout.write(JSON.stringify(reconcileParliamentRoster(roster, directory), null, 2) + '\n');
  } catch {
    // The private lookup input may contain excluded fields. Never print validation values.
    console.error('PARLIAMENT_RECONCILIATION_FAILED');
    process.exitCode = 1;
  }
}
