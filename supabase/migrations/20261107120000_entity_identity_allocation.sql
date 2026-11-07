-- Person mention attachment: a reviewed anchor confirms identity only inside the mention's own clause.
-- public.person_mention_attachment is an exact port of personMentionAttachment in lib/entities/discovery.ts.
-- Only validate_person_evidence_connection is redefined: an exact copy of its definition in
-- 20261017010000_general_person_identity_evidence.sql with the document-wide anchor check replaced.
-- Atomic: every function here, including the redefined validator, changes in one transaction.
-- Completion probe: pg_get_functiondef('public.validate_person_evidence_connection(jsonb)'::regprocedure)
--   contains 'public.person_mention_attachment(o->>''text'',first_char,last_char'.
begin;

create or replace function public.person_mention_attachment_lexicon()
returns jsonb language sql immutable security invoker set search_path=pg_catalog,public as $$
  select jsonb_build_object(
    'abbreviations',to_jsonb(array['mr','mrs','ms','dr','prof','adv','hon','rev','st','mt','no','jr','sr','gen','col','capt','sgt','lt','cllr','inc','ltd','co','vs']::text[]),
    'conflict',to_jsonb(array['not','never','neither','nor','unrelated','different','another','namesake','namesakes','unlike','distinct','mistaken','mistakenly','confused','confuse','confusion','impostor','imposter','impersonator','impersonating','impersonation','parody','fake','isn t','wasn t','aren t','weren t','doesn t','don t','didn t','hasn t','haven t','hadn t','can t','couldn t','won t','wouldn t','shouldn t','ain t','no relation','no connection','no link','no ties','no affiliation','other than','rather than','as opposed to','instead of','same name','also named','also called','by the name of']::text[]),
    'preName',to_jsonb(array['named','called','dubbed','surnamed','other','second']::text[]),
    'document',to_jsonb(array['namesake','namesakes','no relation','same name','not to be confused','also named','also called']::text[]));
$$;

-- ASCII-only lowercase cue form; non-ASCII letters never form cue tokens in either runtime.
create or replace function public.person_mention_cue_text(p_value text)
returns text language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select trim(regexp_replace(translate(normalize(p_value,NFKC),'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'),
    '[^a-z0-9]+',' ','g'));
$$;

-- p_index is a zero-based code point offset, as in the TypeScript rule.
create or replace function public.person_mention_boundary(p_text text, p_index integer)
returns boolean language plpgsql immutable strict security invoker set search_path=pg_catalog,public as $$
declare c text:=substring(p_text from p_index+1 for 1); next_char text; j integer; word text;
begin
  if c in (chr(10),chr(13),';','|') then return true; end if;
  if c not in ('.','!','?',chr(8230)) then return false; end if;
  if p_index+1<length(p_text) then
    next_char:=substring(p_text from p_index+2 for 1);
    if next_char not in (' ',chr(9),chr(10),chr(13),chr(12),chr(11),chr(160)) then return false; end if;
  end if;
  if c<>'.' then return true; end if;
  j:=p_index;
  while j>0 and substring(p_text from j for 1) ~ '^[A-Za-z]$' loop j:=j-1; end loop;
  word:=substring(p_text from j+1 for p_index-j);
  if word ~ '^[A-Z]$' then return false; end if;
  return not (public.person_mention_attachment_lexicon()->'abbreviations' ? lower(word));
end;
$$;

-- Returns null when a reviewed anchor is attached to the mention [p_start,p_end), otherwise the deferral reason.
create or replace function public.person_mention_attachment(p_text text, p_start integer, p_end integer, p_anchors text[])
returns text language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare n integer; window_start integer:=0; window_end integer; i integer; before_text text; after_text text;
  cue_text text; whole_text text; preceding text; lexicon jsonb:=public.person_mention_attachment_lexicon();
begin
  if p_text is null or p_start is null or p_end is null then return 'person_context_not_attached'; end if;
  n:=length(p_text); window_end:=n;
  if p_start<0 or p_end<=p_start or p_end>n then return 'person_context_not_attached'; end if;
  i:=p_start-1;
  while i>=0 loop
    if public.person_mention_boundary(p_text,i) then window_start:=i+1; exit; end if;
    i:=i-1;
  end loop;
  i:=p_end;
  while i<n loop
    if public.person_mention_boundary(p_text,i) then window_end:=i; exit; end if;
    i:=i+1;
  end loop;
  whole_text:=' '||public.person_mention_cue_text(substring(p_text from 1 for p_start)||' '||substring(p_text from p_end+1))||' ';
  if exists(select 1 from jsonb_array_elements_text(lexicon->'document') cue where position(' '||cue||' ' in whole_text)>0)
  then return 'person_context_conflict'; end if;
  before_text:=substring(p_text from window_start+1 for p_start-window_start);
  after_text:=substring(p_text from p_end+1 for window_end-p_end);
  cue_text:=' '||public.person_mention_cue_text(before_text||' '||after_text)||' ';
  if exists(select 1 from jsonb_array_elements_text(lexicon->'conflict') cue where position(' '||cue||' ' in cue_text)>0)
  then return 'person_context_conflict'; end if;
  preceding:=coalesce(substring(public.person_mention_cue_text(before_text) from '([^ ]*)$'),'');
  if lexicon->'preName' ? preceding then return 'person_context_conflict'; end if;
  if exists(select 1 from unnest(coalesce(p_anchors,array[]::text[])) a(value)
    where coalesce(public.entity_connection_name(a.value),'')<>''
      and position(' '||public.entity_connection_name(a.value)||' ' in ' '||public.entity_connection_name(before_text||' '||after_text)||' ')>0)
  then return null; end if;
  return 'person_context_not_attached';
end;
$$;

revoke all on function public.person_mention_attachment_lexicon() from public,anon,authenticated;
revoke all on function public.person_mention_cue_text(text) from public,anon,authenticated;
revoke all on function public.person_mention_boundary(text,integer) from public,anon,authenticated;
revoke all on function public.person_mention_attachment(text,integer,integer,text[]) from public,anon,authenticated;
grant execute on function public.person_mention_attachment_lexicon() to service_role;
grant execute on function public.person_mention_cue_text(text) to service_role;
grant execute on function public.person_mention_boundary(text,integer) to service_role;
grant execute on function public.person_mention_attachment(text,integer,integer,text[]) to service_role;

create or replace function public.validate_person_evidence_connection(p jsonb)
returns void language plpgsql security invoker set search_path=pg_catalog,public as $$
declare o jsonb; v jsonb; r jsonb; s jsonb; first_char integer; last_char integer; offset_chars integer; normalized_context text; matches integer;
begin
  if jsonb_typeof(p) is distinct from 'object' or (select count(*) from jsonb_object_keys(p))<>17
    or p->>'id' is distinct from public.entity_connection_pair_hash(p->>'observationId',p->>'identityKey')
    or p->>'allocationReason' is distinct from 'source_verified_person_context'
    or coalesce(p->>'spanStart','')!~'^[0-9]{1,7}$' or coalesce(p->>'spanEnd','')!~'^[0-9]{1,7}$'
  then raise exception 'INVALID_EVIDENCE_CONNECTION'; end if;
  select payload into o from public.entity_discovery_observations where id=p->>'observationId';
  if o is null or o->>'id' is distinct from p->>'observationId'
    or p->>'sourceIdentity' is distinct from o->>'sourceIdentity' or p->>'sourceRecordId' is distinct from o->>'sourceRecordId'
    or p->>'sourceSha256' is distinct from o->>'sourceSha256' or p->>'contentSha256' is distinct from o->>'contentSha256'
    or p->>'name' is distinct from o->>'name' or p->>'spanStart' is distinct from o->>'start' or p->>'spanEnd' is distinct from o->>'end'
    or p->'sourceUrl' is distinct from o->'sourceUrl' or p->'publishedAt' is distinct from o->'publishedAt'
    or p->'sourceClass' is distinct from o->'sourceClass' or p->'pageStart' is distinct from o->'pageStart' or p->'pageEnd' is distinct from o->'pageEnd'
    or o->>'state' is distinct from 'unresolved' or o->'clientVisible' is distinct from 'false'::jsonb
    or coalesce(o->>'sourceUrl','')='' or coalesce(o->>'publishedAt','')=''
    or length(o->>'text') not between 1 and 2000
  then raise exception 'CONNECTION_OBSERVATION_MISMATCH'; end if;
  first_char:=(p->>'spanStart')::integer; last_char:=(p->>'spanEnd')::integer;
  if last_char<=first_char or last_char>length(o->>'text')
    or substring(o->>'text' from first_char+1 for last_char-first_char) is distinct from p->>'name'
    or encode(sha256(convert_to(o->>'text','UTF8')),'hex') is distinct from p->>'contentSha256'
  then raise exception 'CONNECTION_SPAN_MISMATCH'; end if;
  s:=public.entity_connection_source(p->>'sourceIdentity',p->>'sourceRecordId');
  offset_chars:=coalesce(nullif(split_part(p->>'sourceRecordId',':',2),''),'0')::integer;
  if s is null or length(s->>'text') not between 1 and 1000000
    or encode(sha256(convert_to(s->>'text','UTF8')),'hex') is distinct from p->>'sourceSha256'
    or substring(s->>'text' from offset_chars+1 for length(o->>'text')) is distinct from o->>'text'
    or s->>'url' is distinct from o->>'sourceUrl' or s->>'class' is distinct from o->>'sourceClass'
    or (s->>'publishedAt')::timestamptz is distinct from (o->>'publishedAt')::timestamptz
    or s->'pageStart' is distinct from o->'pageStart' or s->'pageEnd' is distinct from o->'pageEnd'
  then raise exception 'CONNECTION_SOURCE_MISMATCH'; end if;
  select collection into v from public.entity_register_versions where id=p->>'allocationVersionId';
  if v#>>'{snapshot,registerId}' is distinct from 'za-verified-people' then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
  select value into r from jsonb_array_elements((v->>'raw')::jsonb->'people')
    where public.entity_connection_pair_hash('za-verified-people','person:'||(value#>>'{review,canonicalId}'))=p->>'identityKey';
  if r is null or public.entity_connection_name(r#>>'{entity,canonical_name}') is distinct from public.entity_connection_name(o->>'name')
    or (o->>'publishedAt')::timestamptz>now()
    or not exists(select 1 from public.entity_authority_bindings b
      join public.readable_person_binding_versions() current on current.identity_key=b.identity_key
      join public.entity_register_versions archived on archived.id=current.version_id
      join public.entities e on e.id=b.entity_id
      where b.identity_key=p->>'identityKey' and b.entity_id=(r#>>'{review,canonicalId}')::uuid
        and e.type::text='person' and e.name=r#>>'{entity,canonical_name}' and e.metadata->'authorityKeys' ? (p->>'identityKey')
        and current.version_id=p->>'allocationVersionId' and archived.observed_at<=now() and archived.observed_at>now()-interval '7 days')
    or (select count(distinct surface.identity_key) from public.readable_person_name_surfaces() surface
      where surface.normalized_name=public.entity_connection_name(o->>'name'))<>1
    or public.person_mention_attachment(o->>'text',first_char,last_char,
      array(select a->>'value' from jsonb_array_elements(r#>'{review,anchors}') a)) is not null
    or first_char>0 and substring(o->>'text' from first_char for 1) ~ '[[:alnum:]_]'
    or substring(o->>'text' from last_char+1 for 1) ~ '[[:alnum:]_]'
    or substring(o->>'text' from last_char+1) ~ '^[[:space:]]+[[:upper:]][[:alpha:]''’\-]+'
    or substring(o->>'text' from greatest(1,first_char-159) for first_char-greatest(0,first_char-160)) ~* '(Geography|Municipality|Municipal name)[[:space:]]*[:=][^|;\n]*$'
    or substring(o->>'text' from last_char+1 for 80) ~ '^[[:space:]]+((Local|District|Metropolitan)[[:space:]]+)?(Municipality|School|University|Foundation)\M'
  then raise exception 'ALLOCATION_PROOF_REQUIRED'; end if;
end;
$$;

commit;
