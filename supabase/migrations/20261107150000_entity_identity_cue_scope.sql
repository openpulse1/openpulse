-- Scope generic negation and contrast cues to the mention they bear on.
-- Redefines only person_mention_attachment_lexicon and person_mention_attachment from
-- 20261107120000_entity_identity_allocation.sql and adds person_mention_tokens_at; the clause window,
-- boundaries, anchor attachment and the evidence validator are unchanged.
-- Exact port of personMentionAttachment in lib/entities/discovery.ts; keep both identical.

create or replace function public.person_mention_attachment_lexicon()
returns jsonb language sql immutable security invoker set search_path=pg_catalog,public as $$
  select jsonb_build_object(
    'abbreviations',to_jsonb(array['mr','mrs','ms','dr','prof','adv','hon','rev','st','mt','no','jr','sr','gen','col','capt','sgt','lt','cllr','inc','ltd','co','vs']::text[]),
    'clause',to_jsonb(array['namesake','namesakes','same name','not the same','not be the same','not to be the same','also named','also called','by the name of','not to be confused','no relation','impostor','imposter','impersonator','impersonating','impersonation','parody','fake']::text[]),
    'near',to_jsonb(array['not','never','neither','nor','unrelated','different','another','unlike','distinct','mistaken','mistakenly','confused','confuse','confusion','isn t','wasn t','aren t','weren t','doesn t','don t','didn t','hasn t','haven t','hadn t','can t','couldn t','won t','wouldn t','shouldn t','ain t','no connection','no link','no ties','no affiliation','other than','rather than','as opposed to','instead of']::text[]),
    'nearTokens',4,
    'anchorGap',2,
    'preName',to_jsonb(array['named','called','dubbed','surnamed','other','second']::text[]),
    'document',to_jsonb(array['namesake','namesakes','no relation','same name','not to be confused','also named','also called']::text[]));
$$;

-- True when p_cue occurs in p_tokens starting at zero-based position p_start.
create or replace function public.person_mention_tokens_at(p_tokens text[], p_start integer, p_cue text[])
returns boolean language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select p_start>=0 and cardinality(p_cue)>0 and p_start+cardinality(p_cue)<=cardinality(p_tokens)
    and p_tokens[p_start+1:p_start+cardinality(p_cue)]=p_cue;
$$;

-- Returns null when a reviewed anchor is attached to the mention [p_start,p_end), otherwise the deferral reason.
create or replace function public.person_mention_attachment(p_text text, p_start integer, p_end integer, p_anchors text[])
returns text language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare n integer; window_start integer:=0; window_end integer; i integer; before_text text; after_text text;
  whole_text text; lexicon jsonb:=public.person_mention_attachment_lexicon();
  before_tokens text[]; after_tokens text[]; clause_tokens text[]; cue text[]; cue_value text; anchor_tokens text[];
  near_tokens integer:=(lexicon->>'nearTokens')::integer; anchor_gap integer:=(lexicon->>'anchorGap')::integer;
  j integer; gap integer; anchor_value text;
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
  if exists(select 1 from jsonb_array_elements_text(lexicon->'document') d where position(' '||d||' ' in whole_text)>0)
  then return 'person_context_conflict'; end if;
  before_text:=substring(p_text from window_start+1 for p_start-window_start);
  after_text:=substring(p_text from p_end+1 for window_end-p_end);
  before_tokens:=string_to_array(nullif(public.person_mention_cue_text(before_text),''),' ');
  after_tokens:=string_to_array(nullif(public.person_mention_cue_text(after_text),''),' ');
  before_tokens:=coalesce(before_tokens,array[]::text[]); after_tokens:=coalesce(after_tokens,array[]::text[]);
  clause_tokens:=before_tokens||after_tokens;
  for cue_value in select value from jsonb_array_elements_text(lexicon->'clause') loop
    cue:=string_to_array(public.person_mention_cue_text(cue_value),' ');
    for j in 0..cardinality(clause_tokens)-1 loop
      if public.person_mention_tokens_at(clause_tokens,j,cue) then return 'person_context_conflict'; end if;
    end loop;
  end loop;
  if lexicon->'preName' ? coalesce(before_tokens[cardinality(before_tokens)],'') then return 'person_context_conflict'; end if;
  for cue_value in select value from jsonb_array_elements_text(lexicon->'near') loop
    cue:=string_to_array(public.person_mention_cue_text(cue_value),' ');
    for j in 0..least(near_tokens,cardinality(after_tokens))-1 loop
      if public.person_mention_tokens_at(after_tokens,j,cue) then return 'person_context_conflict'; end if;
    end loop;
    for j in greatest(0,cardinality(before_tokens)-near_tokens)..cardinality(before_tokens)-1 loop
      if public.person_mention_tokens_at(before_tokens,j-cardinality(cue)+1,cue) then return 'person_context_conflict'; end if;
    end loop;
    for j in 0..cardinality(clause_tokens)-1 loop
      continue when not public.person_mention_tokens_at(clause_tokens,j,cue);
      for gap in 0..anchor_gap loop
        foreach anchor_value in array coalesce(p_anchors,array[]::text[]) loop
          continue when anchor_value is null or coalesce(public.person_mention_cue_text(anchor_value),'')='';
          anchor_tokens:=string_to_array(public.person_mention_cue_text(anchor_value),' ');
          if public.person_mention_tokens_at(clause_tokens,j+cardinality(cue)+gap,anchor_tokens) then return 'person_context_conflict'; end if;
        end loop;
      end loop;
    end loop;
  end loop;
  if exists(select 1 from unnest(coalesce(p_anchors,array[]::text[])) a(value)
    where coalesce(public.entity_connection_name(a.value),'')<>''
      and position(' '||public.entity_connection_name(a.value)||' ' in ' '||public.entity_connection_name(before_text||' '||after_text)||' ')>0)
  then return null; end if;
  return 'person_context_not_attached';
end;
$$;

revoke all on function public.person_mention_tokens_at(text[],integer,text[]) from public,anon,authenticated;
grant execute on function public.person_mention_tokens_at(text[],integer,text[]) to service_role;
