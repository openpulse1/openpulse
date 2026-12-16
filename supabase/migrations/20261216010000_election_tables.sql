-- Phase 4, stage 1. Apply after the geography foundation. No automatic deployment.
begin;
set local lock_timeout = '10s';

create or replace function public.election_citation_ok(c jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(jsonb_typeof(c)='object' and c->>'sha256' ~ '^[a-f0-9]{64}$'
    and btrim(c->>'file')<>'' and btrim(c->>'sheet')<>'' and btrim(c->>'location')<>'',false)
$$;

create table if not exists public.elections (
  id text primary key,
  kind text not null check (kind in ('municipal','national','provincial','by-election')),
  date date not null,
  name text not null check (btrim(name)<>''),
  batch_sha256 text not null check (batch_sha256 ~ '^[a-f0-9]{64}$'),
  loaded_at timestamptz not null default now()
);
create table if not exists public.election_contests (
  id text primary key,
  election_id text not null references public.elections,
  level text not null check (level in ('national','provincial','municipal','district','ward')),
  geography_code text not null check (btrim(geography_code)<>''),
  council_code text,
  ballot_type text not null,
  boundary_year integer not null,
  province_id uuid references public.geo_provinces,
  district_id uuid references public.geo_districts,
  municipality_id uuid references public.geo_municipalities,
  ward_id uuid references public.geo_wards,
  unlinked_reason text,
  check (level <> 'ward' or (ward_id is null and nullif(btrim(unlinked_reason),'') is not null)
    or (ward_id is not null and unlinked_reason is null)),
  unique(election_id,level,geography_code,ballot_type)
);
create table if not exists public.electoral_results (
  contest_id text not null references public.election_contests,
  ordinal integer not null check (ordinal>0),
  party text,
  candidate text,
  votes integer not null check (votes>=0),
  seats integer check (seats>=0),
  source jsonb not null check (public.election_citation_ok(source)),
  seat_source jsonb check (seats is null or public.election_citation_ok(seat_source)),
  check (nullif(btrim(party),'') is not null or nullif(btrim(candidate),'') is not null),
  primary key(contest_id,ordinal),
  unique nulls not distinct (contest_id,party,candidate)
);
create table if not exists public.contest_totals (
  contest_id text primary key references public.election_contests,
  registered integer check (registered>=0),
  votes_cast integer not null,
  valid integer not null check (valid>=0),
  spoilt integer not null check (spoilt>=0),
  turnout numeric check (turnout>=0),
  seats integer check (seats>=0),
  source jsonb not null check (public.election_citation_ok(source)),
  turnout_source jsonb check (turnout_source is null or public.election_citation_ok(turnout_source)),
  check (valid+spoilt=votes_cast)
);
create table if not exists public.election_events (
  election_id text not null references public.elections,
  geography_code text not null,
  event_date date not null,
  kind text not null check (kind in ('by-election','recount','objection','seat-change')),
  state text not null,
  source jsonb not null check (public.election_citation_ok(source)),
  primary key(election_id,geography_code,event_date,kind)
);

do $$
declare t text;
begin
  foreach t in array array['elections','election_contests','electoral_results','contest_totals','election_events'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('revoke all on public.%I from public,anon,authenticated,service_role',t);
    execute format('grant select,insert on public.%I to service_role',t);
    execute format('drop policy if exists election_service on public.%I',t);
    execute format('create policy election_service on public.%I to service_role using (true) with check (true)',t);
  end loop;
end $$;

-- The archive identifies participation and winners, but gives no incumbency history.
create or replace view public.ward_parties with (security_invoker=true) as
  select c.election_id,c.geography_code,c.boundary_year,c.ward_id,r.party,r.candidate,
    r.votes,r.seats,r.source,r.seat_source
  from public.election_contests c join public.electoral_results r on r.contest_id=c.id
  where c.level='ward' and c.ballot_type='ward';
revoke all on public.ward_parties from public,anon,authenticated;
grant select on public.ward_parties to service_role;

create or replace function public.election_council(p_election text,p_code text)
returns table(party text,votes int,seats int,citation jsonb,seat_citation jsonb)
language sql stable set search_path='' as $$
  select r.party,r.votes,r.seats,r.source,r.seat_source from public.election_contests c
  join public.electoral_results r on r.contest_id=c.id
  where c.election_id=p_election and c.level in ('municipal','district') and c.geography_code=p_code
  order by r.seats desc,r.votes desc,r.party
$$;

create or replace function public.election_ward(p_election text,p_code text)
returns table(party text,candidate text,votes int,margin int,citations jsonb)
language sql stable set search_path='' as $$
  with ranked as (
    select r.* from public.election_contests c join public.electoral_results r on r.contest_id=c.id
    where c.election_id=p_election and c.level='ward' and c.geography_code=p_code and c.ballot_type='ward'
  )
  select w.party,w.candidate,w.votes,
    case when w.candidate is null and (w.party='INDEPENDENT' or
      max(o.votes) filter(where o.party='INDEPENDENT')=max(o.votes)) then null
      else w.votes-max(o.votes) end,
    jsonb_build_object('winner',w.source,'seat',w.seat_source,'others',jsonb_agg(o.source order by o.ordinal))
  from ranked w left join ranked o on o.ordinal<>w.ordinal
  where w.seats=1 group by w.party,w.candidate,w.votes,w.source,w.seat_source
$$;

create or replace function public.election_turnout(p_election text,p_code text)
returns table(registered int,turnout numeric,citation jsonb)
language sql stable set search_path='' as $$
  select t.registered,t.turnout,coalesce(t.turnout_source,t.source)
  from public.election_contests c join public.contest_totals t on t.contest_id=c.id
  where c.election_id=p_election and c.level='municipal' and c.geography_code=p_code
$$;

-- Compare identical codes and official labels only. Absence is not zero.
create or replace function public.election_change(p_before text,p_after text,p_code text)
returns table(party text,vote_change int,seat_change int,citations jsonb)
language sql stable set search_path='' as $$
  select a.party,b.votes-a.votes,b.seats-a.seats,
    jsonb_build_object('before',jsonb_build_array(a.citation,a.seat_citation),
                       'after',jsonb_build_array(b.citation,b.seat_citation))
  from public.election_council(p_before,p_code) a join public.election_council(p_after,p_code) b using(party)
$$;

revoke all on function public.election_citation_ok(jsonb),public.election_council(text,text),
  public.election_ward(text,text),public.election_turnout(text,text),public.election_change(text,text,text)
  from public,anon,authenticated;
grant execute on function public.election_citation_ok(jsonb),public.election_council(text,text),
  public.election_ward(text,text),public.election_turnout(text,text),public.election_change(text,text,text)
  to service_role;
commit;
