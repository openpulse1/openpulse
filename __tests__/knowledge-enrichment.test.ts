import { describe, it, expect } from 'vitest';
import { knowledgeEnrichmentSchema, validateEnrichmentBinding } from '../lib/knowledge/enrichment';
import { chunkProvenanceSchema } from '../lib/knowledge/provenance';
import { releaseHash } from '../scripts/lib/document-chunk-release';

function fixture() {
  const text='Citation header: NPA elections\n😀 NPA discussed police work in Eastern Cape.';
  const start=text.indexOf('😀'); const chars=Array.from(text); const hash=releaseHash(text);
  const locate=(value: string) => {const index=chars.join('').indexOf(value,start); const begin=Array.from(text.slice(0,index)).length;
    return {text:value,start_char:begin,end_char:begin+Array.from(value).length};};
  const provenance=chunkProvenanceSchema.parse({version:1,source_id:'KB-TEST-part-1',manifest_sha256:'a'.repeat(64),
    original_sha256:'b'.repeat(64),original_file:'source.pdf',original_pages:1,derivative_sha256:'c'.repeat(64),
    derivative_file:'chunks.jsonl',derivative_pages:1,source_content_hash:hash,chunk_sha256:hash,
    source_url:'https://example.test/report.pdf',source_author:'IEC',publication_date:null,publication_date_state:'unknown',
    page_reference_basis:'original_pdf_physical_page_1_based',page_start:1,page_end:1,derivative_page_start:1,derivative_page_end:1,
    word_start:0,word_end_exclusive:10,source_spans:[{original_page:1,derivative_page:1,word_start:0,word_end_exclusive:10}],
    omissions:[],corrections_sha256:'c'.repeat(64),corrections:{source_identity:'KB-TEST',source_document_id:'KB-TEST',
      original_chunk:{schema_version:'document_record_chunks_v1',units:[{start_char:start,end_char:chars.length}]}}});
  const row=knowledgeEnrichmentSchema.parse({schema_version:'knowledge_enrichment_mentions_v2',status:'prepared_for_review',
    package_sha256:'d'.repeat(64),release_sha256:'a'.repeat(64),entity_snapshot_sha256:'e'.repeat(64),entity_type_policy_sha256:'f'.repeat(64),
    unit_id:'KB-TEST-part-1',source_id:'KB-TEST',source_identity:'KB-TEST',source_sha256:'b'.repeat(64),source_chunk_index:0,
    chunk_index:0,content_sha256:hash,page_start:1,page_end:1,content_scope:{start_char:start,end_char:chars.length,basis:'prepared_source_units'},
    geography_semantics:'passage_mentions_not_scope',numeric_reliability:{proposed_score:null,status:'scoring_policy_required'},
    entities:['NPA'],people_entities:[],political_party_entities:[],organization_entities:['NPA'],
    topic_tags:['policing_and_criminal_justice'],province_tags:['eastern_cape'],ambiguous_entity_mentions:[],
    evidence:{entities:[{entity_id:'744d772b-bbe5-4b7a-9e0b-447e00f83d09',name:'NPA',type:'political_party',enrichment_type:'institution',
      type_basis:'reviewed_type_policy',basis:'canonical_name',...locate('NPA')}],
      topics:[{topic:'policing_and_criminal_justice',...locate('police')}],provinces:[{province:'eastern_cape',...locate('Eastern Cape')}]},
    source_classification:{source_authority:'primary_official',factual_reliability:'authoritative_record',basis:'frozen_source_register'}});
  return {text,row,provenance};
}

describe('knowledge enrichment boundaries',()=>{
  it('preserves Unicode offsets and distinguishes canonical from enrichment type',()=>{
    const f=fixture(); expect(()=>validateEnrichmentBinding(f.row,f.text,0,f.provenance)).not.toThrow();
    expect(f.row.evidence.entities[0]).toMatchObject({type:'political_party',enrichment_type:'institution'});
  });
  it('refuses a true header match outside the bound source text',()=>{
    const f=fixture(); f.row.evidence.entities[0].start_char=17; f.row.evidence.entities[0].end_char=20;
    expect(()=>validateEnrichmentBinding(f.row,f.text,0,f.provenance)).toThrow('ENRICHMENT_EVIDENCE_SPAN');
  });
  it('refuses a widened source scope even when its evidence spans are real',()=>{
    const f=fixture(); f.row.content_scope.start_char=0;
    expect(()=>validateEnrichmentBinding(f.row,f.text,0,f.provenance)).toThrow('ENRICHMENT_SOURCE_SCOPE');
  });
  it('refuses party tags that contradict the corrected institution type',()=>{
    const f=fixture(); f.row.political_party_entities=['NPA'];
    expect(()=>validateEnrichmentBinding(f.row,f.text,0,f.provenance)).toThrow('ENRICHMENT_TAG_EVIDENCE_MISMATCH');
  });
  it('refuses passage identity drift and invented numeric reliability',()=>{
    const f=fixture(); f.row.page_end=2;
    expect(()=>validateEnrichmentBinding(f.row,f.text,0,f.provenance)).toThrow('ENRICHMENT_PASSAGE_BINDING');
    expect(()=>knowledgeEnrichmentSchema.parse({...fixture().row,numeric_reliability:{proposed_score:0.95,status:'scoring_policy_required'}})).toThrow();
  });
});
