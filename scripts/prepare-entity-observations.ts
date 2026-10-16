import { readFile, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { createObservation } from '../lib/entities/observations';
import { sha256, stableJson } from '../lib/entities/discovery';

const trialReport = z.object({
  version: z.literal('entity_allocation_trial_v1'), status: z.literal('complete'),
  implementation_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  output_sha256: z.object({ 'passages.jsonl': z.string().regex(/^[a-f0-9]{64}$/) }),
  sampled_passages: z.number().int().nonnegative(),
});
const trialRow = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  source_identity: z.string(), source_url: z.string().nullable(), source_sha256: z.string(),
  content_sha256: z.string(), text: z.string(), page_start: z.number(), page_end: z.number(),
  publication_date: z.string().nullable(), scopes: z.array(z.tuple([z.number().int(), z.number().int()])),
  observations: z.array(z.object({ decision: z.string(), text: z.string(), start_char: z.number().int(), end_char: z.number().int() })),
});
const retained = new Set(['unresolved_surface_form', 'ambiguous_identity', 'overlapping_name_unresolved']);

function publicationDate(value: string | null): string | null {
  if (!value) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const iso = `${value}T00:00:00.000Z`;
    if (new Date(iso).toISOString() !== iso) throw new Error('INVALID_SOURCE_DATE');
    return iso;
  }
  return z.string().datetime({ offset: true }).parse(value);
}

/** Offline bridge to the same observation contract used by server-side staging. */
export async function prepareEntityObservations(trialDirectory: string, expectedReportSha: string, output: string) {
  const reportBytes = await readFile(join(trialDirectory, 'report.json'), 'utf8');
  if (sha256(reportBytes) !== expectedReportSha) throw new Error('TRIAL_REPORT_BINDING');
  const report = trialReport.parse(JSON.parse(reportBytes));
  const passages = await readFile(join(trialDirectory, 'passages.jsonl'), 'utf8');
  if (sha256(passages) !== report.output_sha256['passages.jsonl']) throw new Error('TRIAL_PASSAGE_BINDING');
  const observations = new Map<string, ReturnType<typeof createObservation>>();
  let rows = 0;
  let retainedOccurrences = 0;
  for (const line of passages.split('\n').filter(Boolean)) {
    const row = trialRow.parse(JSON.parse(line));
    rows++;
    for (const observed of row.observations.filter(item => retained.has(item.decision))) {
      if (!row.scopes.some(([start, end]) => start <= observed.start_char && observed.end_char <= end)) throw new Error('OBSERVATION_OUTSIDE_SOURCE');
      const observation = createObservation({ sourceIdentity: row.source_identity, sourceRecordId: row.id, sourceUrl: row.source_url, sourceClass: 'document',
        sourceSha256: row.source_sha256, contentSha256: row.content_sha256, text: row.text, name: observed.text,
        start: observed.start_char, end: observed.end_char, pageStart: row.page_start, pageEnd: row.page_end,
        publishedAt: publicationDate(row.publication_date), extractionVersion: report.implementation_sha256 });
      const prior = observations.get(observation.id);
      if (prior && stableJson(prior) !== stableJson(observation)) throw new Error('OBSERVATION_REPLAY_CONFLICT');
      observations.set(observation.id, observation);
      retainedOccurrences++;
    }
  }
  if (rows !== report.sampled_passages) throw new Error('TRIAL_PASSAGE_COUNT');
  const serialized = [...observations.values()].sort((a, b) => a.id.localeCompare(b.id)).map(stableJson).join('\n') + '\n';
  const manifest = { version: 'entity-observation-package-v1', trialReportSha256: expectedReportSha,
    passagesRead: rows, retainedOccurrences, distinctObservations: observations.size,
    duplicateOccurrences: retainedOccurrences - observations.size, observationsSha256: sha256(serialized),
    clientPublicationEligible: false, productionWrites: 0, providerCalls: 0 };
  await mkdir(output, { recursive: false });
  try {
    await writeFile(join(output, 'observations.jsonl.tmp'), serialized);
    await rename(join(output, 'observations.jsonl.tmp'), join(output, 'observations.jsonl'));
    await writeFile(join(output, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  } catch (error) {
    await rm(output, { recursive: true });
    throw error;
  }
  return manifest;
}

async function main() {
  const [trial, reportSha, output, ...extra] = process.argv.slice(2);
  if (!trial || !reportSha || !output || extra.length) throw new Error('USAGE: prepare-entity-observations <trial-directory> <report-sha256> <new-output-directory>');
  console.log(JSON.stringify(await prepareEntityObservations(resolve(trial), reportSha, resolve(output))));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error(error instanceof Error ? error.message : 'PREPARATION_FAILED'); process.exitCode = 1; });
}
