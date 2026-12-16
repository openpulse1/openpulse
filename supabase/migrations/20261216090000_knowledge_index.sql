-- Capture only keys. Re-read the current eligible row on delivery, including
-- after a delete/reinsert. The log deliberately has no cascading foreign key.
create table if not exists public.knowledge_index_changes (
  seq bigserial primary key,
  chunk_id uuid not null,
  op text not null check (op in ('upsert','delete')),
  at timestamptz not null default clock_timestamp()
);
create table if not exists public.knowledge_index_state (
  index_name text primary key check (index_name ~ '^kc-v[1-9][0-9]{0,5}$'),
  last_seq bigint not null default 0 check (last_seq >= 0),
  owner_id uuid,
  lease_until timestamptz,
  diff_count integer check (diff_count >= 0),
  diff_since timestamptz
);
alter table public.knowledge_index_changes enable row level security;
alter table public.knowledge_index_state enable row level security;
revoke all on public.knowledge_index_changes, public.knowledge_index_state from public, anon, authenticated, service_role;
revoke all on sequence public.knowledge_index_changes_seq_seq from public, anon, authenticated, service_role;
grant select on public.knowledge_index_changes, public.knowledge_index_state to service_role;
drop policy if exists service_read on public.knowledge_index_changes;
create policy service_read on public.knowledge_index_changes for select to service_role using (true);
drop policy if exists service_read on public.knowledge_index_state;
create policy service_read on public.knowledge_index_state for select to service_role using (true);

create or replace function public.capture_knowledge_index_change()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- Allocate seq only while holding the writer lock until commit. Otherwise
  -- a later commit can move the consumer past an invisible lower sequence.
  perform pg_catalog.pg_advisory_xact_lock(712409, 1);
  if tg_op = 'DELETE' or (tg_op = 'UPDATE' and old.id is distinct from new.id) then
    insert into public.knowledge_index_changes(chunk_id,op) values (old.id,'delete');
  end if;
  if tg_op <> 'DELETE' then
    insert into public.knowledge_index_changes(chunk_id,op) values (new.id,'upsert');
  end if;
  return null;
end $$;
revoke all on function public.capture_knowledge_index_change() from public, anon, authenticated, service_role;
drop trigger if exists capture_knowledge_index on public.knowledge_chunks;
create trigger capture_knowledge_index after insert or update or delete on public.knowledge_chunks
for each row execute function public.capture_knowledge_index_change();

-- One bounded writer per physical index, including rebuild and reconciliation.
create or replace function public.claim_knowledge_index(p_index text, p_owner uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if p_owner is null then raise exception 'owner required'; end if;
  insert into public.knowledge_index_state as s(index_name,owner_id,lease_until)
  values(p_index,p_owner,clock_timestamp()+interval '5 minutes')
  on conflict(index_name) do update set owner_id=excluded.owner_id, lease_until=excluded.lease_until
    where s.lease_until is null or s.lease_until < clock_timestamp()
  returning jsonb_build_object('cursor',last_seq,'diff_count',diff_count,'diff_since',diff_since) into result;
  return result;
end $$;

create or replace function public.checkpoint_knowledge_index(
  p_index text, p_owner uuid, p_seq bigint, p_diff integer, p_release boolean
) returns void language plpgsql security definer set search_path = '' as $$
begin
  update public.knowledge_index_state set
    last_seq=coalesce(p_seq,last_seq),
    diff_count=coalesce(p_diff,diff_count),
    diff_since=case when p_diff is null then diff_since when p_diff=0 then null
                    else coalesce(diff_since,clock_timestamp()) end,
    owner_id=case when not p_release then owner_id end,
    lease_until=case when not p_release then lease_until end
  where index_name=p_index and owner_id=p_owner and lease_until>clock_timestamp()
    and (p_seq is null or (p_seq>=last_seq and exists(select from public.knowledge_index_changes where seq=p_seq)));
  if not found then raise exception 'invalid checkpoint or expired lease'; end if;
end $$;
revoke all on function public.claim_knowledge_index(text,uuid),
  public.checkpoint_knowledge_index(text,uuid,bigint,integer,boolean) from public,anon,authenticated;
grant execute on function public.claim_knowledge_index(text,uuid),
  public.checkpoint_knowledge_index(text,uuid,bigint,integer,boolean) to service_role;
notify pgrst, 'reload schema';
