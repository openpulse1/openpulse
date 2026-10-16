-- Appointment claims are source statements, never open-ended tenure intervals.
create table public.entity_appointment_claims (
  id text primary key check(id ~ '^[a-f0-9]{64}$'),
  entity_id uuid not null references public.entities(id),
  identity_key text not null references public.entity_authority_bindings(identity_key),
  body jsonb not null,
  revoked boolean not null default false,
  created_at timestamptz not null default clock_timestamp()
);
create index entity_appointment_claims_lookup on public.entity_appointment_claims(entity_id,identity_key,created_at desc)
  where not revoked;
alter table public.entity_appointment_claims enable row level security;
revoke all on public.entity_appointment_claims from public,anon,authenticated,service_role;
grant select,insert on public.entity_appointment_claims to service_role;
grant update(revoked) on public.entity_appointment_claims to service_role;

create function public.guard_entity_appointment_claim()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
declare binding jsonb; source jsonb;
begin
  if tg_op='DELETE' then raise exception 'IMMUTABLE_APPOINTMENT_CLAIM'; end if;
  if tg_op='UPDATE' then
    if old.revoked or not new.revoked or (to_jsonb(old)-'revoked') is distinct from (to_jsonb(new)-'revoked')
      then raise exception 'IMMUTABLE_APPOINTMENT_CLAIM'; end if;
    return new;
  end if;
  if jsonb_typeof(new.body) is distinct from 'object' or octet_length(new.body::text)>2000000
    or new.body->>'version' is distinct from 'appointment-evidence-package-v2'
    or new.body->>'state' is distinct from 'corroborated_candidate'
    or new.body->'clientVisible' is distinct from 'false'::jsonb
    or new.body->>'packageSha256' is distinct from new.id
    or new.body->>'identityKey' is distinct from new.identity_key
    or new.identity_key is distinct from public.entity_connection_pair_hash('za-parliament-members',new.body->>'authorityId')
    or new.id is distinct from encode(sha256(convert_to(public.entity_publication_json(new.body-'packageSha256'),'UTF8')),'hex')
    or new.body#>>'{appointment,datePrecision}' is distinct from 'day'
    or new.body#>'{appointment,departureDate}' is distinct from 'null'::jsonb
    or new.body#>'{appointment,ongoingTenureEstablished}' is distinct from 'false'::jsonb
    or coalesce(new.body#>>'{appointment,effectiveDate}','') !~ '^\d{4}-\d{2}-\d{2}$'
    or jsonb_typeof(new.body->'sources') is distinct from 'object'
    or not ((new.body->'sources') ?& array['biography','members','ministers','profile'])
    then raise exception 'INVALID_APPOINTMENT_CLAIM'; end if;
  for source in select value from jsonb_each(new.body->'sources') loop
    if jsonb_typeof(source->'raw') is distinct from 'string'
      or jsonb_typeof(source->'retrievedAt') is distinct from 'string'
      or source->>'sourceSha256' is distinct from encode(sha256(convert_to(source->>'raw','UTF8')),'hex')
      or (source->>'retrievedAt')::timestamptz>now()
      or (source->>'retrievedAt')::timestamptz<=now()-interval '7 days'
      then raise exception 'INVALID_APPOINTMENT_SOURCE'; end if;
  end loop;
  select body into binding from public.entity_authority_bindings
    where identity_key=new.identity_key and entity_id=new.entity_id;
  if binding is null then raise exception 'APPOINTMENT_BINDING_REQUIRED'; end if;
  perform public.validate_entity_authority_binding(binding);
  if binding#>>'{evidence,name}' is distinct from new.body->>'name'
    or binding#>>'{evidence,sourceSha256}' is distinct from new.body#>>'{sources,members,sourceSha256}'
    then raise exception 'APPOINTMENT_REGISTER_MISMATCH'; end if;
  return new;
end;
$$;
create trigger entity_appointment_claim_guard before insert or update or delete on public.entity_appointment_claims
  for each row execute function public.guard_entity_appointment_claim();

create function public.store_entity_appointment_claim(p_entity_id uuid,p_package jsonb)
returns jsonb language plpgsql security invoker set search_path=pg_catalog,public as $$
declare inserted integer; existing public.entity_appointment_claims;
begin
  insert into public.entity_appointment_claims(id,entity_id,identity_key,body)
    values(p_package->>'packageSha256',p_entity_id,p_package->>'identityKey',p_package)
    on conflict(id) do nothing;
  get diagnostics inserted=row_count;
  select * into existing from public.entity_appointment_claims where id=p_package->>'packageSha256';
  if existing.revoked or existing.body is distinct from p_package or existing.entity_id is distinct from p_entity_id
    then raise exception 'APPOINTMENT_REPLAY_CONFLICT'; end if;
  return jsonb_build_object('id',existing.id,'replayed',inserted=0);
end;
$$;
revoke all on function public.guard_entity_appointment_claim(),public.store_entity_appointment_claim(uuid,jsonb) from public,anon,authenticated;
grant execute on function public.guard_entity_appointment_claim(),public.store_entity_appointment_claim(uuid,jsonb) to service_role;
