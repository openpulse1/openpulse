begin;
set local lock_timeout='3s';
create index if not exists m6_entries_gin on public.entity_discovery_v2_mentions
  using gin ((payload->'entries') jsonb_path_ops);
create index if not exists m6_moves on public.entity_m4_changes(new_person,kind,record_id);
create or replace function public.m6_entity_evidence(p_ids uuid[], p_from date default null,
  p_to date default null, p_limit int default 40) returns jsonb
language plpgsql stable security definer set search_path='' set statement_timeout='2s' as $$
declare
  target uuid;
  result jsonb := '[]';
  records jsonb;
  offices jsonb;
  cap int := least(coalesce(p_limit,40),100);
begin
  if coalesce(cardinality(p_ids),0) not between 1 and 4 or array_position(p_ids,null) is not null
     or cap < 1 or p_from > p_to then raise exception 'M6_INVALID_BOUNDS'; end if;
  for target in select distinct id from public.entities e where id=any(p_ids) and active
    and not exists(select from public.entity_m4_retired r where r.person=e.id) order by id loop
    -- M4 also accepts individual previously unresolved occurrences. A group answer
    -- produces no occurrence dependency and cannot admit a record.
    with candidates as materialized (
      select job_id from public.entity_discovery_v2_mentions
        where payload->'entries' @> jsonb_build_array(jsonb_build_array(target::text))
      union
      select split_part(record_id,':',1)::bigint from public.entity_m4_effective_owners
        where kind='mention' and person=target and record_id ~ '^[0-9]+:[0-9]+:[0-9]+$'
      union
      select split_part(record_id,':',1)::bigint from public.entity_m4_current
        where kind='mention' and new_person=target and record_id ~ '^[0-9]+:[0-9]+:[0-9]+$'
    ), newest as (
      -- Preserve source order before the lateral scan. Do not limit raw hits:
      -- retired, moved and retracted occurrences must not crowd out older links.
      select q.job_id,q.record_id,q.source,q.document_ref,q.page_offset,q.article_id,
        source_day.day,m.payload
      from candidates k join public.entity_discovery_v2_mentions m using(job_id)
      join public.entity_discovery_v2_queue q using(job_id)
      cross join lateral (select (m.payload->>'sourceDate')::date as day offset 0) source_day
      where q.state='saved' and source_day.day
        between coalesce(p_from,'-infinity') and coalesce(p_to,'infinity')
      order by day desc,q.job_id desc offset 0
    ), latest as (
      select q.job_id,q.record_id,q.source,q.document_ref,q.page_offset,q.day,
        q.payload->>'sourceSha256' as digest,hit.start_char,hit.end_char,hit.tier,hit.receipt
      from newest q cross join lateral (
        select e->5->pos as start_char,e->5->(pos+1) as end_char,
          case when q.source='articles' then coalesce(a.length_tier,
            entity_publication_internal.article_tier(entity_publication_internal.article_words(a.content))) end as tier,
          c.receipt
        from jsonb_array_elements(q.payload->'entries') with ordinality t(e,idx)
        cross join lateral generate_series(0,jsonb_array_length(e->5)-2,2) pos
        cross join lateral (select concat_ws(':',q.job_id,idx,pos/2) as key) occurrence
        left join public.articles a on a.id=q.article_id
        left join lateral (select * from public.entity_m4_changes where kind='mention'
          and record_id=occurrence.key order by sequence desc limit 1) c on true
        left join lateral (select count(distinct depends_on_id) n,min(depends_on_id) owner
          from public.entity_dependencies where dependent_kind='mention' and dependent_id=occurrence.key
          and depends_on_kind='entity') d on true
        where e->>1='0' and (q.source<>'articles' or a.id is not null)
          and case when c.sequence is not null then c.new_person=target
                   when d.n>0 then d.n=1 and d.owner=target::text
                   else e->>2='0' and e->>3=target::text end
        order by idx,pos limit 1
      ) hit
      order by q.day desc,q.job_id desc limit cap
    )
    select coalesce(jsonb_agg(to_jsonb(l)-'job_id'||jsonb_build_object('level','confirmed')
      order by day desc,job_id desc),'[]') into records from latest l;

    select coalesce(jsonb_agg(to_jsonb(o)),'[]') into offices from (
      select f.office_status, f.effective_date,f.departure_date,f.review_until,f.publication_hash,
        f.body_id, f.claim#>>'{data,office}' as office, f.claim#>>'{data,portfolio}' as portfolio,
        f.claim#>>'{data,headTitle}' as title,c.receipt
      from public.entity_m2_fact_heads h join public.entity_m2_fact_versions f using(record_key,version_sha256)
      left join lateral (select * from public.entity_m4_changes where kind='fact'
        and record_id=f.version_sha256 order by sequence desc limit 1) c on true
      where (case when c.sequence is null then f.canonical_id else c.new_person end)=target
        and f.kind in ('office_fact','cabinet_entry','institution_head')
        and coalesce(f.departure_date,'infinity')>=coalesce(p_from,'-infinity')
        and coalesce(f.effective_date,'-infinity')<=coalesce(p_to,'infinity')
      order by f.effective_date desc nulls last,f.record_key limit 40
    ) o;
    result := result || jsonb_build_array(jsonb_build_object('id',target,'offices',offices,'records',records,
      'counts',(select coalesce(jsonb_agg(to_jsonb(b)),'[]') from (
        select x->>'source' as source,left(x->>'day',7) as month,count(*) as total
        from jsonb_array_elements(records) x group by 1,2 order by 1,2) b)));
  end loop;
  return result;
end $$;
revoke all on function public.m6_entity_evidence(uuid[],date,date,int) from public,anon,authenticated;
grant execute on function public.m6_entity_evidence(uuid[],date,date,int) to service_role;
notify pgrst,'reload schema';
commit;
