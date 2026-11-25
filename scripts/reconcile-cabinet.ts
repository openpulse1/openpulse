#!/usr/bin/env tsx
import { readFileSync } from 'node:fs';
import { CABINET_DIRECTORY_URL, CabinetDirectoryError, linkCabinetToParliament, parseCabinetDirectory } from '../lib/entities/connectors/cabinet';
import { parseParliamentDirectory } from '../lib/entities/connectors/parliament';
import { reconcileParliamentRoster, ReviewedParliamentMatchError } from '../lib/entities/connectors/parliament-roster';

const [capture, retrievedAt, parliament, roster, reviewed, ...extra] = process.argv.slice(2);
if (!capture || !retrievedAt || !parliament || !roster || !reviewed || extra.length) {
  console.error('Usage: reconcile-cabinet <cabinet.html> <retrieved-at> <parliament.html> <roster.json> <accepted-tier-A.json>');
  process.exitCode = 2;
} else {
  try {
    const members = parseParliamentDirectory(readFileSync(parliament, 'utf8'));
    const reconciliation = reconcileParliamentRoster(JSON.parse(readFileSync(roster, 'utf8')), members, JSON.parse(readFileSync(reviewed, 'utf8')));
    const source = parseCabinetDirectory(readFileSync(capture, 'utf8'), CABINET_DIRECTORY_URL, retrievedAt);
    process.stdout.write(JSON.stringify({ ...source, records: linkCabinetToParliament(source.records, members, reconciliation) }, null, 2) + '\n');
  } catch (error) {
    console.error(error instanceof CabinetDirectoryError || error instanceof ReviewedParliamentMatchError ? error.code : 'CABINET_RECONCILIATION_FAILED');
    process.exitCode = 1;
  }
}
