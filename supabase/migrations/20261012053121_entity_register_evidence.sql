-- Public-source archives are server-only; identities never overwrite canonical entities.
create table public.entity_register_versions (
  id text primary key check (id ~ '^[a-f0-9]{64}$'),
  register_id text not null,
  observed_at timestamptz not null,
  collection jsonb not null,
  created_at timestamptz not null default now()
);
create table public.entity_register_heads (
  register_id text primary key,
  version_id text not null references public.entity_register_versions(id),
  observed_at timestamptz not null,
  revoked boolean not null default false
);
create table public.entity_register_names (
  version_id text not null references public.entity_register_versions(id),
  identity_key text not null check (identity_key ~ '^[a-f0-9]{64}$'),
  record_id text not null,
  normalized_name text not null check(length(normalized_name) between 1 and 256),
  primary key(version_id, identity_key)
);
create index entity_register_names_lookup on public.entity_register_names(normalized_name, version_id);
create index entity_register_names_identity on public.entity_register_names(identity_key, version_id);
alter table public.entity_register_versions enable row level security;
alter table public.entity_register_heads enable row level security;
alter table public.entity_register_names enable row level security;
revoke all on public.entity_register_versions, public.entity_register_heads, public.entity_register_names from public, anon, authenticated;
grant select, insert on public.entity_register_versions, public.entity_register_names to service_role;
grant select, insert, update on public.entity_register_heads to service_role;

create function public.store_entity_register(p_collection jsonb, p_names jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare
  version text := p_collection#>>'{receipt,snapshotSha256}';
  register text := p_collection#>>'{snapshot,registerId}';
  observed timestamptz := (p_collection#>>'{snapshot,retrievedAt}')::timestamptz;
  prior jsonb;
  item jsonb;
  advanced integer;
begin
  if version is null or version !~ '^[a-f0-9]{64}$' or register is distinct from 'za-parliament-members'
    or observed is null or observed > now() + interval '1 minute'
    or jsonb_typeof(p_names) is distinct from 'array' or jsonb_array_length(p_names) not between 1 and 1000
    or jsonb_array_length(p_names) is distinct from jsonb_array_length(p_collection#>'{snapshot,records}')
    or encode(sha256(convert_to(p_collection->>'raw','UTF8')), 'hex') is distinct from p_collection#>>'{snapshot,sourceSha256}'
    then raise exception 'INVALID_REGISTER_COLLECTION'; end if;
  perform pg_advisory_xact_lock(hashtextextended(register, 0));
  insert into public.entity_register_versions(id,register_id,observed_at,collection)
    values(version,register,observed,p_collection) on conflict do nothing;
  select collection into strict prior from public.entity_register_versions where id=version;
  if prior is distinct from p_collection then raise exception 'REGISTER_REPLAY_CONFLICT'; end if;
  for item in select value from jsonb_array_elements(p_names) loop
    insert into public.entity_register_names(version_id, identity_key, record_id, normalized_name)
      values(version,item->>'identityKey',item->>'recordId',item->>'normalizedName') on conflict do nothing;
    if not exists(select 1 from public.entity_register_names where version_id=version and identity_key=item->>'identityKey'
      and record_id=item->>'recordId' and normalized_name=item->>'normalizedName') then
      raise exception 'REGISTER_INDEX_CONFLICT'; end if;
  end loop;
  if (select count(*) from public.entity_register_names where version_id=version) <> jsonb_array_length(p_names) then
    raise exception 'REGISTER_INDEX_COUNT_MISMATCH'; end if;
  insert into public.entity_register_heads(register_id,version_id,observed_at) values(register,version,observed)
    on conflict(register_id) do update set version_id=excluded.version_id,observed_at=excluded.observed_at
    where not entity_register_heads.revoked and entity_register_heads.observed_at < excluded.observed_at;
  get diagnostics advanced = row_count;
  return jsonb_build_object('version',version,'records',jsonb_array_length(p_names),'advanced',advanced=1);
end;
$$;
revoke all on function public.store_entity_register(jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.store_entity_register(jsonb,jsonb) to service_role;

create function public.find_entity_register_names(p_names text[], p_identity text default null)
returns table(identity_key text,record_id text,normalized_name text,version_id text)
language sql stable security invoker set search_path=pg_catalog,public as $$
  select n.identity_key,n.record_id,n.normalized_name,n.version_id
  from public.entity_register_names n
  join public.entity_register_heads h on h.version_id=n.version_id
  where not h.revoked and cardinality(p_names) <= 512
    and (n.normalized_name = any(p_names) or n.identity_key=p_identity)
  order by n.normalized_name,n.identity_key limit 51;
$$;
revoke all on function public.find_entity_register_names(text[],text) from public,anon,authenticated;
grant execute on function public.find_entity_register_names(text[],text) to service_role;
