-- Review finding 15 (founder decision, 7 November 2026): a parliamentary question's year belongs
-- in its reference, not in its record type. "oral question" with "Question 101/2026" is the form.
--
-- 1. normalize_matter_reference keys every spelling of a year-qualified question reference
--    ("Question 101/2026", "Question 101 of 2026", "Q101/2026", "Question No. 101 (2026)") as
--    QUESTION-101-2026, so ownership, replay and comparison agree across importers. Every other
--    reference normalises exactly as before. Digits are never altered. Kept identical to
--    normalizeMatterReference in lib/entities/matters.ts.
-- 2. A BEFORE INSERT guard on entity_matter_anchors refuses, for question record types, a record
--    type that contains a year (MATTER_RECORD_TYPE_HAS_YEAR) and a reference without one
--    (MATTER_QUESTION_YEAR_REQUIRED). It is separate from guard_entity_matter_anchor.
-- Production holds no matter anchors when this is applied, so no stored key changes.
begin;

create or replace function public.normalize_matter_reference(p text)
returns text language sql immutable strict parallel safe set search_path=pg_catalog as $$
  select case
    when m is not null then 'QUESTION-' || m[1] || '-' || m[2]
    else upper(regexp_replace(regexp_replace(p, '[[:space:]/.-]+', '-', 'g'), '^-+|-+$', '', 'g'))
  end
  from (select regexp_match(regexp_replace(p, '^\s+|\s+$', '', 'g'),
    '^(?:question|q)[[:space:].]*(?:no[[:space:].]*)?([0-9]{1,6})[[:space:]]*(?:[/(,-]|of)[[:space:]]*((?:19|20)[0-9]{2})\)?$',
    'i') as m) q
$$;

create or replace function public.matter_question_anchor_problem(p_record_type text, p_reference text)
returns text language sql immutable parallel safe set search_path=pg_catalog,public as $$
  select case
    when coalesce(p_record_type, '') !~* '\mquestions?\M' then null
    when p_record_type ~ '\m(19|20)[0-9]{2}\M' then 'MATTER_RECORD_TYPE_HAS_YEAR'
    when public.normalize_matter_reference(coalesce(p_reference, '')) ~ '^QUESTION-[0-9]{1,6}-(19|20)[0-9]{2}$' then null
    else 'MATTER_QUESTION_YEAR_REQUIRED'
  end
$$;

create or replace function public.guard_entity_matter_question_anchor()
returns trigger language plpgsql security invoker set search_path=pg_catalog,public as $$
declare v_problem text;
begin
  v_problem := public.matter_question_anchor_problem(new.record_type, new.reference);
  if v_problem is not null then raise exception '%', v_problem; end if;
  return new;
end $$;

drop trigger if exists entity_matter_anchors_question_rules on public.entity_matter_anchors;
create trigger entity_matter_anchors_question_rules before insert on public.entity_matter_anchors
  for each row execute function public.guard_entity_matter_question_anchor();

revoke all on function public.matter_question_anchor_problem(text, text), public.guard_entity_matter_question_anchor()
  from public, anon, authenticated;
grant execute on function public.matter_question_anchor_problem(text, text), public.guard_entity_matter_question_anchor()
  to service_role;

commit;
