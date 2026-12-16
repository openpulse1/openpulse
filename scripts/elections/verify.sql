-- Read-only checks against the December stage-one archives loaded in a disposable database.
begin read only;
set local role service_role;
do $$
begin
  if not exists (select from public.election_ward('by-1102','30802002')
    where party='AFRICAN NATIONAL CONGRESS' and votes=1368 and margin=527
      and citations->'winner'->>'sheet'='BYELEC_Detailed') then raise exception 'ward mismatch'; end if;
  if not exists (select from public.election_council('municipal-2011','BUF')
    where party='AFRICAN NATIONAL CONGRESS' and votes=297833 and seats=71
      and public.election_citation_ok(citation) and public.election_citation_ok(seat_citation))
    then raise exception 'council mismatch'; end if;
  if not exists (select from public.election_change('municipal-2011','municipal-2016','BUF')
    where party='AFRICAN NATIONAL CONGRESS' and vote_change=-29781 and seat_change=-11)
    then raise exception 'comparison mismatch'; end if;
  if not exists (select from public.election_turnout('municipal-2016','BUF')
    where registered=419044 and round(turnout*100,2)=55.93 and public.election_citation_ok(citation))
    then raise exception 'turnout mismatch'; end if;
  if not exists (select from public.electoral_results r join public.election_contests c on c.id=r.contest_id
    where c.election_id='national-2019' and r.party='AFRICAN NATIONAL CONGRESS'
    and r.votes=10026475 and r.seats=230) then raise exception 'national mismatch'; end if;
  if exists (select from public.election_contests c
    left join public.contest_totals t on t.contest_id=c.id
    left join public.electoral_results r on r.contest_id=c.id
    group by c.id,t.contest_id
    having t.valid is null or sum(r.votes)<>t.valid or sum(r.seats) is distinct from t.seats
      or t.valid+t.spoilt<>t.votes_cast or not bool_and(public.election_citation_ok(r.source)))
    then raise exception 'reconciliation failed'; end if;
end $$;
select e.id,e.date,count(distinct c.id) contests,count(r.ordinal) result_rows,
  count(distinct c.id) filter(where c.unlinked_reason is not null) unlinked,
  count(distinct c.id) filter(where r.seats is null) unknown_allocations
from public.elections e left join public.election_contests c on e.id=c.election_id
left join public.electoral_results r on r.contest_id=c.id group by e.id order by e.date,e.id;
rollback;
