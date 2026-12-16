-- COPY input comes from the loader, never from a supplied SQL path.
begin;
set local role service_role;
set local search_path = pg_catalog, public;
set local lock_timeout = '5s';
set local statement_timeout = '120s';
create temp table batch (b jsonb) on commit drop;
copy batch from stdin with (format csv);
-- BATCH
\.
create temp table meta on commit drop as select b-'contests' as b from batch;
select pg_advisory_xact_lock(hashtextextended(b->>'id', 0)) from meta;
do $$
begin
  if exists (select from meta join public.elections e on e.id=b->>'id' where e.batch_sha256<>b->>'hash')
    then raise exception 'conflicting election receipt'; end if;
end $$;
select exists(select from meta join public.elections e on e.id=b->>'id') as replay \gset
\if :replay
\else
insert into public.elections(id,kind,date,name,batch_sha256)
select b->>'id',b->>'kind',(b->>'date')::date,b->>'name',b->>'hash' from meta;
create temp table incoming on commit drop as
select b->>'id' as election, (b->>'year')::int as yr, c->>'level' as lvl, c->>'code' as code,
  concat_ws(':',b->>'id',c->>'level',c->>'code',c->>'ballot') as id, c
from meta cross join jsonb_array_elements((select b->'contests' from batch)) c;

-- Version and code must agree. Multiple matches cannot be guessed.
insert into public.election_contests(id,election_id,level,geography_code,council_code,ballot_type,
  boundary_year,province_id,district_id,municipality_id,ward_id,unlinked_reason)
with wards as (
  select ward_code,version_year,count(*) n,min(id::text)::uuid as id
  from public.geo_wards group by 1,2
), mun as (
  select municipality_code,version_year,min(id::text)::uuid as id
  from public.geo_municipalities group by 1,2 having count(*)=1
), districts as (
  select district_code,version_year,min(id::text)::uuid as id
  from public.geo_districts group by 1,2 having count(*)=1
), provinces as (
  select province_code,version_year,min(id::text)::uuid as id
  from public.geo_provinces group by 1,2 having count(*)=1
)
select i.id,election,lvl,code,c->>'council',c->>'ballot',yr,p.id,d.id,m.id,
  case when w.n=1 then w.id end,
  case when lvl='ward' and w.n is null then 'no ward for code and boundary year'
       when w.n>1 then 'ambiguous ward for code and boundary year' end
from incoming i
left join wards w on lvl='ward' and (w.ward_code,w.version_year)=(code,yr)
left join mun m on (m.municipality_code,m.version_year)=(c->>'council',yr)
left join districts d on lvl='district' and (d.district_code,d.version_year)=(code,yr)
left join provinces p on lvl='provincial' and (p.province_code,p.version_year)=(code,yr);

insert into public.contest_totals
select id,(c->>'registered')::int,(c->>'cast')::int,(c->>'valid')::int,(c->>'spoilt')::int,
  (c->>'turnout')::numeric,(c->>'seats')::int,c->'source',c->'turnout_source' from incoming;
insert into public.electoral_results
select i.id,n,r->>'party',r->>'candidate',(r->>'votes')::int,(r->>'seats')::int,r->'source',
  coalesce(r->'seat_source',c->'seat_source')
from incoming i cross join lateral jsonb_array_elements(c->'results') with ordinality a(r,n);
insert into public.election_events
select b->>'id',event->>'code',(b->>'date')::date,'by-election',event->>'state',event->'source'
from meta cross join lateral jsonb_array_elements(b->'events') event;
\endif

do $$
begin
 if exists (
   select 1 from meta join public.election_contests c on c.election_id=b->>'id'
   left join public.contest_totals t on t.contest_id=c.id
   left join public.electoral_results r on r.contest_id=c.id
   group by c.id,t.contest_id
   having sum(r.votes) is distinct from t.valid or t.valid is null
     or sum(r.seats) is distinct from t.seats or t.valid+t.spoilt<>t.votes_cast
 ) then raise exception 'election totals disagree'; end if;
end $$;
select jsonb_build_object('id',e.id,'sha256',e.batch_sha256,'loaded',e.loaded_at,'replay',:'replay'::boolean,
 'contests',count(c.id),'rows',coalesce(sum(a.n),0),'unlinked',coalesce(jsonb_object_agg(c.geography_code,c.unlinked_reason)
   filter(where c.unlinked_reason is not null),'{}'),
 'unresolved_seats',count(*) filter(where c.id is not null and t.seats is null),
 'events',(select count(*) from public.election_events v where v.election_id=e.id))
from meta join public.elections e on e.id=b->>'id'
left join public.election_contests c on c.election_id=e.id
left join public.contest_totals t on t.contest_id=c.id
left join lateral (select count(*) n from public.electoral_results r where r.contest_id=c.id) a on true
group by e.id;
commit;
