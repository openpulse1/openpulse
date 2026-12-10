begin read only;
set local search_path = pg_catalog, public;
set local statement_timeout = '90s';

-- On a disposable restore with M2 installed, include the live fact heads.
-- The earlier projection remains available on pre-M2 backups.
select to_regprocedure('entity_publication_internal.m2_census()') is not null as m2_census_installed \gset
\if :m2_census_installed
select entity_publication_internal.m2_census();
\else

with snapshot_entities as (
  select e.id, jsonb_build_object(
    'id', e.id, 'name', e.name, 'type', e.type,
    'aliases', coalesce((
      select jsonb_agg(alias.name order by alias.name collate "C")
      from (
        select scrubbed.name from (
          select btrim(v #>> '{}') as name
          from jsonb_array_elements(case jsonb_typeof(e.metadata->'aliases')
            when 'array' then e.metadata->'aliases'
            when 'string' then jsonb_build_array(e.metadata->'aliases') else '[]'::jsonb end) v
          where jsonb_typeof(v)='string'
          union
          select btrim(v #>> '{}') from jsonb_array_elements(case jsonb_typeof(e.metadata->'alias')
            when 'array' then e.metadata->'alias'
            when 'string' then jsonb_build_array(e.metadata->'alias') else '[]'::jsonb end) v
          where jsonb_typeof(v)='string'
          union
          select btrim(s.name) from public.entity_person_name_surfaces s where s.record_id=e.id
        ) scrubbed where scrubbed.name <> ''
      ) alias
    ), '[]'::jsonb),
    'authorityKeys', coalesce((
      select jsonb_agg(k.key order by k.key collate "C") from (
        select jsonb_array_elements_text(coalesce(nullif(e.metadata->'authorityKeys','null'), '[]'::jsonb)) as key
        union select b.identity_key from public.entity_authority_bindings b where b.entity_id=e.id
      ) k
    ), '[]'::jsonb)
  ) item from public.entities e
), snapshot_anchors as (
  select issuing_authority, jurisdiction, record_type, normalized_reference,
    jsonb_build_object('issuingAuthority', issuing_authority, 'jurisdiction', jurisdiction,
      'recordType', record_type, 'reference', reference, 'canonicalId', entity_id) item
  from public.entity_matter_anchors
)
select jsonb_build_object(
  'entities', coalesce((select jsonb_agg(item order by id) from snapshot_entities), '[]'::jsonb),
  'anchors', coalesce((select jsonb_agg(item order by issuing_authority, jurisdiction, record_type, normalized_reference)
    from snapshot_anchors), '[]'::jsonb),
  -- Milestone 2 fact revision storage does not exist in this backup.
  'revisions', '[]'::jsonb
);
\endif
commit;
