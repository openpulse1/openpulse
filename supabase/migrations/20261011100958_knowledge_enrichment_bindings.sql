-- Metadata only. Application is separate from this migration and bounded to one run.
begin;

alter table public.knowledge_chunks add column enrichment_provenance jsonb;
alter table public.knowledge_chunk_staging add column enrichment_provenance jsonb;

create function public.enrichment_text_array(value jsonb)
returns text[] language sql immutable security invoker set search_path = ''
as $$ select coalesce(array_agg(item order by ordinal), '{}'::text[])
  from jsonb_array_elements_text(value) with ordinality as x(item, ordinal) $$;

create function public.valid_knowledge_enrichment(e jsonb, body text, p_chunk_index integer,
  first_page integer, last_page integer, provenance jsonb)
returns boolean language plpgsql immutable security invoker set search_path = ''
as $$
declare field text; proof jsonb; group_name text; expected jsonb; first_char integer; last_char integer; original jsonb;
begin
  if jsonb_typeof(e) is distinct from 'object' or provenance is null
    or e->>'schema_version' is distinct from 'knowledge_enrichment_mentions_v2'
    or e->>'status' is distinct from 'prepared_for_review'
    or e->>'geography_semantics' is distinct from 'passage_mentions_not_scope'
    or e->'numeric_reliability' is distinct from '{"proposed_score":null,"status":"scoring_policy_required"}'::jsonb
    or e->>'unit_id' is distinct from provenance->>'source_id'
    or e->>'source_id' is distinct from provenance->'corrections'->>'source_document_id'
    or e->>'source_identity' is distinct from provenance->'corrections'->>'source_identity'
    or e->>'source_sha256' is distinct from provenance->>'original_sha256'
    or e->>'release_sha256' is distinct from provenance->>'manifest_sha256'
    or e->>'content_sha256' is distinct from encode(sha256(convert_to(body, 'UTF8')), 'hex')
    or e->>'content_sha256' is distinct from provenance->>'chunk_sha256'
    or e->>'chunk_index' is distinct from p_chunk_index::text
    or e->>'page_start' is distinct from first_page::text
    or e->>'page_end' is distinct from last_page::text then return false; end if;
  original := provenance->'corrections'->'original_chunk';
  if original->>'schema_version' = 'document_record_chunks_v1' then
    first_char := (original->'units'->0->>'start_char')::integer;
    last_char := (original->'units'->(jsonb_array_length(original->'units')-1)->>'end_char')::integer;
    if e->'content_scope'->>'basis' is distinct from 'prepared_source_units' then return false; end if;
  else
    first_char := 0; last_char := char_length(body);
    if e->'content_scope'->>'basis' is distinct from 'legacy_source_chunk' then return false; end if;
  end if;
  if first_char is null or last_char is null or first_char < 0 or first_char >= last_char or last_char > char_length(body)
    or e->'content_scope'->>'start_char' is distinct from first_char::text
    or e->'content_scope'->>'end_char' is distinct from last_char::text then return false; end if;
  foreach field in array array['package_sha256','release_sha256','source_sha256','content_sha256','entity_snapshot_sha256'] loop
    if jsonb_typeof(e->field) is distinct from 'string' or not (e->>field) ~ '^[0-9a-f]{64}$' then return false; end if;
  end loop;
  if e->'entity_type_policy_sha256' is distinct from 'null'::jsonb and (
    jsonb_typeof(e->'entity_type_policy_sha256') is distinct from 'string'
    or not (e->>'entity_type_policy_sha256') ~ '^[0-9a-f]{64}$') then return false; end if;
  foreach field in array array['entities','people_entities','organization_entities','political_party_entities','topic_tags','province_tags'] loop
    if jsonb_typeof(e->field) is distinct from 'array' then return false; end if;
    if exists(select 1 from jsonb_array_elements(e->field) v where jsonb_typeof(v) <> 'string' or btrim(v #>> '{}') = '') then return false; end if;
  end loop;
  foreach group_name in array array['entities','topics','provinces'] loop
    if jsonb_typeof(e->'evidence'->group_name) is distinct from 'array' then return false; end if;
    for proof in select value from jsonb_array_elements(e->'evidence'->group_name) loop
      if jsonb_typeof(proof->'start_char') is distinct from 'number'
        or jsonb_typeof(proof->'end_char') is distinct from 'number'
        or not (proof->>'start_char') ~ '^[0-9]+$' or not (proof->>'end_char') ~ '^[0-9]+$'
        or jsonb_typeof(proof->'text') is distinct from 'string' then return false; end if;
      if (proof->>'start_char')::integer >= (proof->>'end_char')::integer
        or (proof->>'start_char')::integer < first_char or (proof->>'end_char')::integer > last_char
        or substring(body from (proof->>'start_char')::integer + 1 for (proof->>'end_char')::integer - (proof->>'start_char')::integer)
           is distinct from proof->>'text' then return false; end if;
    end loop;
  end loop;
  if e->'entities' is distinct from jsonb_path_query_array(e, '$.evidence.entities[*].name')
    or e->'people_entities' is distinct from jsonb_path_query_array(e, '$.evidence.entities[*] ? (@.enrichment_type == "person").name')
    or e->'political_party_entities' is distinct from jsonb_path_query_array(e, '$.evidence.entities[*] ? (@.enrichment_type == "political_party").name')
    or e->'organization_entities' is distinct from jsonb_path_query_array(e, '$.evidence.entities[*] ? (@.enrichment_type == "institution" || @.enrichment_type == "organization" || @.enrichment_type == "company").name')
    then return false; end if;
  foreach group_name in array array['topics','provinces'] loop
    field := case when group_name = 'topics' then 'topic' else 'province' end;
    select coalesce(jsonb_agg(label order by label collate "C"), '[]'::jsonb) into expected
      from (select distinct p->>field as label from jsonb_array_elements(e->'evidence'->group_name) p) labels;
    if e->(case when group_name = 'topics' then 'topic_tags' else 'province_tags' end) is distinct from expected then return false; end if;
  end loop;
  return true;
exception when others then return false;
end $$;

create function public.enforce_knowledge_enrichment()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if TG_OP = 'UPDATE' and old.enrichment_provenance is not null and new.enrichment_provenance is null then
    raise exception 'ENRICHMENT_CANNOT_BE_DETACHED' using errcode = '55000';
  end if;
  if TG_OP = 'INSERT' and new.ingestion_version = 'prepared_chunks_v1+document_record_chunks_v1' then
    select s.enrichment_provenance into new.enrichment_provenance
      from public.knowledge_chunk_staging s
      where s.ingestion_run_id = new.ingestion_batch_id and s.chunk_index = new.chunk_index;
    if new.enrichment_provenance is null then
      raise exception 'ENRICHMENT_REQUIRED: prepared release has no bound metadata' using errcode = '55000';
    end if;
  end if;
  if new.enrichment_provenance is not null then
    if not public.valid_knowledge_enrichment(new.enrichment_provenance, new.content, new.chunk_index,
      new.page_start, new.page_end, new.source_provenance) then
      raise exception 'ENRICHMENT_BINDING_FAILED' using errcode = '55000';
    end if;
    new.entities := public.enrichment_text_array(new.enrichment_provenance->'entities');
    new.people_entities := public.enrichment_text_array(new.enrichment_provenance->'people_entities');
    new.organization_entities := public.enrichment_text_array(new.enrichment_provenance->'organization_entities');
    new.political_party_entities := public.enrichment_text_array(new.enrichment_provenance->'political_party_entities');
    new.topic_tags := public.enrichment_text_array(new.enrichment_provenance->'topic_tags');
    new.province_tags := public.enrichment_text_array(new.enrichment_provenance->'province_tags');
  end if;
  return new;
end $$;

-- Runs before the existing FTS trigger, so search text includes the new mentions.
create trigger knowledge_chunks_enrichment_trigger before insert or update on public.knowledge_chunks
  for each row execute function public.enforce_knowledge_enrichment();

create function public.apply_knowledge_enrichment(p_run_id uuid, p_package_sha256 text, p_rows jsonb)
returns jsonb language plpgsql security invoker set search_path = '' set statement_timeout = '120s'
as $$
declare r public.knowledge_ingestion_runs; current_row record; e jsonb; i integer; n integer; changed integer := 0;
begin
  if p_package_sha256 is null or not p_package_sha256 ~ '^[0-9a-f]{64}$'
    or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'ENRICHMENT_INVALID_PACKAGE' using errcode = '22023';
  end if;
  select * into r from public.knowledge_ingestion_runs where id = p_run_id for update;
  if not found or r.state not in ('staging','ready','promoted')
    or r.parser_version <> 'prepared_chunks_v1' or r.chunker_version <> 'document_record_chunks_v1' then
    raise exception 'ENRICHMENT_RUN_MISMATCH' using errcode = '55000';
  end if;
  n := jsonb_array_length(p_rows);
  if n < 1 or n > 500 or n <> r.expected_chunk_count then
    raise exception 'ENRICHMENT_COUNT_MISMATCH' using errcode = '55000';
  end if;
  if r.state = 'promoted' then
    perform 1 from public.knowledge_chunks where ingestion_batch_id = p_run_id for update;
    if (select count(*) from public.knowledge_chunks where ingestion_batch_id = p_run_id) <> n then
      raise exception 'ENRICHMENT_TARGET_COUNT_MISMATCH' using errcode = '55000';
    end if;
  else
    perform 1 from public.knowledge_chunk_staging where ingestion_run_id = p_run_id for update;
    if (select count(*) from public.knowledge_chunk_staging where ingestion_run_id = p_run_id) <> n then
      raise exception 'ENRICHMENT_TARGET_COUNT_MISMATCH' using errcode = '55000';
    end if;
  end if;
  -- Validate the entire unit before updating any row. Exceptions roll back the unit.
  for i in 0..n-1 loop
    e := p_rows->i;
    if r.state = 'promoted' then
      select content, content_hash, chunk_index, page_start, page_end, source_provenance, enrichment_provenance,
        coalesce(cardinality(entities),0) + coalesce(cardinality(people_entities),0) + coalesce(cardinality(political_party_entities),0)
        + coalesce(cardinality(organization_entities),0) + coalesce(cardinality(topic_tags),0) + coalesce(cardinality(province_tags),0) as tag_count
        into current_row from public.knowledge_chunks where ingestion_batch_id = p_run_id and chunk_index = i;
    else
      select content, content_hash, chunk_index, page_start, page_end, source_provenance, enrichment_provenance, 0 as tag_count
        into current_row from public.knowledge_chunk_staging where ingestion_run_id = p_run_id and chunk_index = i;
    end if;
    if not found or e->>'package_sha256' is distinct from p_package_sha256
      or e->>'release_sha256' is distinct from r.provenance_manifest_sha256
      or current_row.content_hash is distinct from e->>'content_sha256'
      or not public.valid_knowledge_enrichment(e, current_row.content, current_row.chunk_index,
        current_row.page_start, current_row.page_end, current_row.source_provenance) then
      raise exception 'ENRICHMENT_TARGET_BINDING_FAILED: index %', i using errcode = '55000';
    end if;
    if (current_row.enrichment_provenance is not null and current_row.enrichment_provenance is distinct from e)
      or (current_row.enrichment_provenance is null and current_row.tag_count <> 0) then
      raise exception 'ENRICHMENT_CONFLICT: index %', i using errcode = '55000';
    end if;
  end loop;
  if r.state = 'promoted' then
    update public.knowledge_chunks k set enrichment_provenance = e.value
      from jsonb_array_elements(p_rows) e
      where k.ingestion_batch_id = p_run_id and k.chunk_index = (e.value->>'chunk_index')::integer
        and k.enrichment_provenance is distinct from e.value;
  else
    update public.knowledge_chunk_staging s set enrichment_provenance = e.value
      from jsonb_array_elements(p_rows) e
      where s.ingestion_run_id = p_run_id and s.chunk_index = (e.value->>'chunk_index')::integer
        and s.enrichment_provenance is distinct from e.value;
  end if;
  get diagnostics changed = row_count;
  return jsonb_build_object('run_id',p_run_id,'rows',n,'changed',changed,'already_applied',changed=0,'target_state',r.state);
end $$;

revoke all on function public.enrichment_text_array(jsonb) from public, anon, authenticated;
revoke all on function public.valid_knowledge_enrichment(jsonb,text,integer,integer,integer,jsonb) from public, anon, authenticated;
revoke all on function public.enforce_knowledge_enrichment() from public, anon, authenticated;
revoke all on function public.apply_knowledge_enrichment(uuid,text,jsonb) from public, anon, authenticated;
grant execute on function public.enrichment_text_array(jsonb) to service_role;
grant execute on function public.valid_knowledge_enrichment(jsonb,text,integer,integer,integer,jsonb) to service_role;
grant execute on function public.enforce_knowledge_enrichment() to service_role;
grant execute on function public.apply_knowledge_enrichment(uuid,text,jsonb) to service_role;
commit;
