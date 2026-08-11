-- Prevent repeated pending access requests for the same normalized address.
-- The public route returns the same accepted response for a new or duplicate
-- request, while this database constraint closes concurrent insertion races.

do $$
declare
  duplicate_count integer;
begin
  if to_regclass('public.access_requests') is null then
    raise exception 'Precondition failed: public.access_requests is missing'
      using errcode = '55000';
  end if;

  if to_regclass('public.access_requests_pending_email_key') is not null then
    raise exception 'Precondition failed: access_requests_pending_email_key already exists'
      using errcode = '55000';
  end if;

  select count(*) into duplicate_count
  from (
    select lower(btrim(email))
    from public.access_requests
    where status = 'pending'
    group by lower(btrim(email))
    having count(*) > 1
  ) duplicates;

  if duplicate_count <> 0 then
    raise exception 'Precondition failed: found % duplicate pending normalized email groups', duplicate_count
      using errcode = '55000';
  end if;
end;
$$;

create unique index access_requests_pending_email_key
  on public.access_requests (lower(btrim(email)))
  where status = 'pending';
