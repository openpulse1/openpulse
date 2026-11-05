import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { normalizeEntityName } from '@/lib/ai/entity-name-matcher';
import { personResearchArtifactReader } from './person-research';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const sourceSchema = z.object({ source_id: z.string().regex(/^SRC-\d{4}$/u), url: z.url(), publisher: z.string(),
  title: z.string(), collected_at: z.iso.datetime({ offset: true }), explicit_publication_date: z.string().nullable(),
  retained_file: z.string() }).strict();
const candidateSchema = z.object({ temp_ref: z.string().regex(/^PDC-\d{3}$/u), name: z.string().min(3),
  disposition: z.enum(['supported', 'ambiguous', 'unresolved']), corpus_article_ids: z.array(z.uuid()),
  source_checks: z.array(z.object({ url: z.url(), publisher: z.string(), title: z.string(), date: z.string().nullable() }).passthrough()),
  source_count: z.number().int().nonnegative(), existing_canonical_uuid: z.uuid().nullable(),
}).passthrough();
const manifestSchema = z.object({ package: z.literal('person-discovery-research-v1'), corpus_input_sha256: digest,
  total_candidates: z.number().int().min(1).max(500), total_sources: z.number().int().max(5000), source_files: z.number().int(),
  supported: z.number().int(), ambiguous: z.number().int(), unresolved: z.number().int(), existing_confirmed: z.number().int(),
  files: z.record(z.string(), digest), generated_at: z.iso.datetime({ offset: true }) }).strict();
const hash = (raw: Buffer) => createHash('sha256').update(raw).digest('hex');
const lines = (raw: Buffer): unknown[] => new TextDecoder('utf-8', { fatal: true }).decode(raw).split(/\r?\n/u).filter(line => line.trim()).map(line => JSON.parse(line));

/** Checked metadata adapter. Missing retained responses remain omissions, never supporting evidence. */
export function auditSubmittedPersonResearch(directory: string, corpusFile: string) {
  const read = personResearchArtifactReader(directory), manifestBytes = read('manifest.json');
  const manifest = manifestSchema.parse(JSON.parse(manifestBytes.toString('utf8'))), corpusBytes = readFileSync(corpusFile);
  if (corpusBytes.length > 64_000_000 || hash(corpusBytes) !== manifest.corpus_input_sha256) throw new Error('RESEARCH_CORPUS_HASH_MISMATCH');
  const corpus = z.object({ articles: z.array(z.object({ id: z.uuid(), title: z.string().nullable(), content: z.string().nullable() }).passthrough()),
    canonical_entities: z.array(z.object({ id: z.uuid(), name: z.string(), type: z.string(), aliases: z.array(z.string()).nullable().optional() }).passthrough()) }).passthrough().parse(JSON.parse(corpusBytes.toString('utf8')));
  const files = new Map<string, Buffer>();
  for (const [path, expected] of Object.entries(manifest.files)) {
    const bytes = read(path);
    if (hash(bytes) !== expected) throw new Error('RESEARCH_ARTIFACT_HASH_MISMATCH');
    files.set(path, bytes);
  }
  for (const path of ['candidates.jsonl', 'sources.jsonl', 'unresolved.jsonl', 'REVIEW.md']) if (!files.has(path)) throw new Error('RESEARCH_REQUIRED_ARTIFACT_MISSING');
  const candidates = lines(files.get('candidates.jsonl')!).map(row => candidateSchema.parse(row));
  const sources = lines(files.get('sources.jsonl')!).map(row => sourceSchema.parse(row));
  if (candidates.length !== manifest.total_candidates || sources.length !== manifest.total_sources || sources.length !== manifest.source_files
    || new Set(candidates.map(row => row.temp_ref)).size !== candidates.length || new Set(sources.map(row => row.source_id)).size !== sources.length) throw new Error('RESEARCH_ROW_COUNT_MISMATCH');
  for (const state of ['supported', 'ambiguous', 'unresolved'] as const) if (candidates.filter(row => row.disposition === state).length !== manifest[state]) throw new Error('RESEARCH_DISPOSITION_COUNT_MISMATCH');
  const unresolved = lines(files.get('unresolved.jsonl')!).map(row => z.object({ temp_ref: z.string() }).passthrough().parse(row).temp_ref).sort();
  if (JSON.stringify(unresolved) !== JSON.stringify(candidates.filter(row => row.disposition !== 'supported').map(row => row.temp_ref).sort())) throw new Error('RESEARCH_UNRESOLVED_COVERAGE_MISMATCH');
  const sourceRows = sources.map(source => {
    const stub = JSON.parse(read('sources/' + source.retained_file).toString('utf8'));
    if (stub.source_id !== source.source_id || stub.url !== source.url || stub.publisher !== source.publisher || stub.collected_at !== source.collected_at) throw new Error('RESEARCH_REFERENCE_RECEIPT_MISMATCH');
    return { ...source, retainedReceiptSha256: hash(read('sources/' + source.retained_file)), truncatedUrl: /\.\.\.|…/u.test(source.url), retainedResponse: false as const };
  });
  const articles = new Map(corpus.articles.map(row => [row.id, [row.title, row.content].filter(Boolean).join('\n\n')]));
  const entries = candidates.map(row => {
    const checks = row.source_checks.map(check => {
      const source = sourceRows.find(source => source.url === check.url && source.publisher === check.publisher);
      if (!source) throw new Error('RESEARCH_SOURCE_REFERENCE_MISSING');
      return { sourceId: source.source_id, url: check.url, publisher: check.publisher, truncatedUrl: source.truncatedUrl };
    });
    if (checks.length !== row.source_count) throw new Error('RESEARCH_SOURCE_COUNT_MISMATCH');
    const existingMatches = corpus.canonical_entities.filter(entity => [entity.name, ...entity.aliases ?? []]
      .some(name => normalizeEntityName(name) === normalizeEntityName(row.name))).map(entity => ({ id: entity.id, name: entity.name, type: entity.type }));
    const supportedArticleIds = row.corpus_article_ids.filter(id => articles.get(id)?.includes(row.name));
    return { reference: row.temp_ref, name: row.name, submittedDisposition: row.disposition,
      state: row.disposition === 'ambiguous' ? 'ambiguous' as const : 'needs_evidence' as const,
      reasons: ['retained_source_responses_missing', 'supporting_quotations_missing', 'same_person_correspondence_unverified',
        ...(checks.some(check => check.truncatedUrl) ? ['truncated_reference_url'] : []),
        ...(supportedArticleIds.length !== row.corpus_article_ids.length ? ['corpus_reference_name_mismatch'] : [])],
      existingMatches, supportedArticleIds, submittedArticleIds: row.corpus_article_ids, sources: checks };
  });
  return { version: 'submitted-person-research-audit-v1', manifestSha256: hash(manifestBytes), corpusSha256: hash(corpusBytes),
    counts: { candidates: entries.length, acceptedIdentities: 0, ambiguous: entries.filter(row => row.state === 'ambiguous').length,
      needsEvidence: entries.filter(row => row.state === 'needs_evidence').length, sourceReferences: sources.length,
      distinctUrls: new Set(sources.map(row => row.url)).size, publisherLabels: new Set(sources.map(row => row.publisher)).size,
      sourceHosts: new Set(sources.map(row => new URL(row.url).hostname.toLowerCase().replace(/^www\./u, ''))).size,
      truncatedUrls: sourceRows.filter(row => row.truncatedUrl).length, retainedResponses: 0,
      exactExistingMatches: entries.filter(row => row.existingMatches.length).length },
    entries, sourceRows, productionWrites: 0, providerCalls: 0, clientPublicationEligible: false };
}
