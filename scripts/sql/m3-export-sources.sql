-- Same snapshot and SAST bounds as m3-export-mentions.sql. Fail closed on possible personal numbers.
with sources as (
  select q.job_id, q.source, q.record_id,
    case when a.id is not null then a.title || coalesce(E'\n\n'||a.content,'')
      when jsonb_typeof(d.pages->q.page_offset->'text')='string' then d.pages->q.page_offset->>'text' end as passage
  from public.entity_discovery_v2_mentions m join public.entity_discovery_v2_queue q using(job_id)
  left join public.articles a on q.source='articles' and a.id=q.article_id
  left join public.official_document_versions d on q.source='official_document_versions'
    and (d.source_key,d.native_id,d.raw_sha256,d.metadata_sha256,d.download_reference,d.parser_version)
      = (q.document_ref->>0,q.document_ref->>1,q.document_ref->>2,q.document_ref->>3,q.document_ref->>4,q.document_ref->>5)
  where saved_at >= coalesce(current_setting('m3.start_day',true)::date,'-infinity')::timestamp at time zone 'Africa/Johannesburg'
    and saved_at < coalesce(current_setting('m3.end_day',true)::date,'infinity')::timestamp at time zone 'Africa/Johannesburg'
)
select case when bool_or(passage is null or (passage || ' ' || record_id) ~ '(^|[^[:alnum:]])([0-9][[:space:]-]*){12}[0-9]([^[:alnum:]]|$)')
  then null else jsonb_agg(jsonb_build_object('job',job_id::text,'source',source,
    'recordId',record_id,'text',passage) order by job_id) end from sources;
