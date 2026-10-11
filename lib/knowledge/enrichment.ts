import { z } from 'zod';
import type { ChunkProvenance } from './provenance';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const offset = z.number().int().nonnegative();
const proof = z.object({ start_char: offset, end_char: z.number().int().positive(), text: z.string().min(1) });
const names = z.array(z.string().min(1));
const kind = z.enum(['person', 'political_party', 'institution', 'organization', 'company', 'industry', 'context']);
const sourceUnits = z.object({ schema_version: z.literal('document_record_chunks_v1'),
  units: z.array(z.object({ start_char: offset, end_char: z.number().int().positive() })).min(1) });

/** These values record literal mentions; they do not accept a source's factual claims. */
export const knowledgeEnrichmentSchema = z.object({
  schema_version: z.literal('knowledge_enrichment_mentions_v2'), status: z.literal('prepared_for_review'),
  package_sha256: sha, release_sha256: sha, entity_snapshot_sha256: sha, entity_type_policy_sha256: sha.nullable(),
  unit_id: z.string().min(1), source_id: z.string().min(1), source_identity: z.string().min(1), source_sha256: sha,
  source_chunk_index: offset, chunk_index: offset, content_sha256: sha,
  page_start: z.number().int().positive(), page_end: z.number().int().positive(),
  content_scope: z.object({ start_char: offset, end_char: z.number().int().positive(), basis: z.enum(['legacy_source_chunk', 'prepared_source_units']) }),
  geography_semantics: z.literal('passage_mentions_not_scope'),
  numeric_reliability: z.object({ proposed_score: z.null(), status: z.literal('scoring_policy_required') }),
  entities: names, people_entities: names, political_party_entities: names, organization_entities: names,
  topic_tags: names, province_tags: names,
  evidence: z.object({
    entities: z.array(proof.extend({ entity_id: z.string().uuid(), name: z.string().min(1), type: kind,
      enrichment_type: kind, type_basis: z.enum(['entity_snapshot', 'reviewed_type_policy']), basis: z.string().min(1) })),
    topics: z.array(proof.extend({ topic: z.string().min(1) })),
    provinces: z.array(proof.extend({ province: z.string().min(1) })),
  }),
  source_classification: z.object({ source_authority: z.string().nullable(), factual_reliability: z.string().nullable(),
    basis: z.string().min(1), register_sha256: sha.optional(), policy_source_ids: names.optional() }),
  ambiguous_entity_mentions: z.array(proof.extend({ candidate_ids: z.array(z.string().uuid()).min(2) })),
}).passthrough();

export type KnowledgeEnrichment = z.infer<typeof knowledgeEnrichmentSchema>;
export const ENRICHMENT_TAG_FIELDS = ['entities', 'people_entities', 'political_party_entities', 'organization_entities', 'topic_tags', 'province_tags'] as const;

export function validateEnrichmentBinding(e: KnowledgeEnrichment, text: string, index: number, provenance: ChunkProvenance): void {
  const corrections = provenance.corrections as { source_document_id?: string; source_identity?: string; original_chunk?: unknown };
  if (e.chunk_index !== index || e.unit_id !== provenance.source_id || e.source_id !== corrections.source_document_id
    || e.source_identity !== corrections.source_identity || e.source_sha256 !== provenance.original_sha256
    || e.release_sha256 !== provenance.manifest_sha256 || e.content_sha256 !== provenance.chunk_sha256
    || e.page_start !== provenance.page_start || e.page_end !== provenance.page_end) throw new Error('ENRICHMENT_PASSAGE_BINDING');
  const chars = Array.from(text);
  const scope = e.content_scope;
  if (scope.start_char >= scope.end_char || scope.end_char > chars.length) throw new Error('ENRICHMENT_SOURCE_SCOPE');
  const original = sourceUnits.safeParse(corrections.original_chunk);
  const expectedScope = original.success ? { start_char: original.data.units[0].start_char,
    end_char: original.data.units.at(-1)!.end_char, basis: 'prepared_source_units' }
    : { start_char: 0, end_char: chars.length, basis: 'legacy_source_chunk' };
  if (scope.start_char !== expectedScope.start_char || scope.end_char !== expectedScope.end_char
    || scope.basis !== expectedScope.basis) throw new Error('ENRICHMENT_SOURCE_SCOPE');
  for (const p of [...Object.values(e.evidence).flat(), ...e.ambiguous_entity_mentions]) {
    if (p.start_char < scope.start_char || p.start_char >= p.end_char || p.end_char > scope.end_char || chars.slice(p.start_char, p.end_char).join('') !== p.text) {
      throw new Error('ENRICHMENT_EVIDENCE_SPAN');
    }
  }
  const entities = e.evidence.entities;
  const expected = {
    entities: entities.map(p => p.name),
    people_entities: entities.filter(p => p.enrichment_type === 'person').map(p => p.name),
    political_party_entities: entities.filter(p => p.enrichment_type === 'political_party').map(p => p.name),
    organization_entities: entities.filter(p => ['institution', 'organization', 'company'].includes(p.enrichment_type)).map(p => p.name),
    topic_tags: [...new Set(e.evidence.topics.map(p => p.topic))].sort(),
    province_tags: [...new Set(e.evidence.provinces.map(p => p.province))].sort(),
  };
  if (ENRICHMENT_TAG_FIELDS.some(field => JSON.stringify(e[field]) !== JSON.stringify(expected[field]))
    || new Set(e.entities).size !== e.entities.length) throw new Error('ENRICHMENT_TAG_EVIDENCE_MISMATCH');
}
