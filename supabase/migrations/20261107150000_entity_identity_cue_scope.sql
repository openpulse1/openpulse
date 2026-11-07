-- Person mention attachment grammar and scoped cues.
-- Redefines person_mention_attachment_lexicon and person_mention_attachment from
-- 20261107120000_entity_identity_allocation.sql and adds the token and grammar helpers below; the clause
-- window, boundaries and the evidence validator are unchanged. Exact port of personMentionAttachment
-- in lib/entities/discovery.ts; keep both identical. Atomic: the lexicon and every function that reads
-- it change in one transaction. Completion probe:
--   public.person_mention_attachment_lexicon()->>'grammarVersion' = 'person-attachment-grammar-v1'
begin;

create or replace function public.person_mention_attachment_lexicon()
returns jsonb language sql immutable security invoker set search_path=pg_catalog,public as $$
  select jsonb_build_object(
    'abbreviations',to_jsonb(array['mr','mrs','ms','dr','prof','adv','hon','rev','st','mt','no','jr','sr','gen','col','capt','sgt','lt','cllr','inc','ltd','co','vs']::text[]),
    'clause',to_jsonb(array['namesake','namesakes','same name','not the same','not be the same','not to be the same','also named','also called','by the name of','not to be confused','no relation','impostor','imposter','impersonator','impersonating','impersonation','parody','fake','no affiliation','no connection','no link','no ties','not affiliated','unaffiliated','not associated','is not the','was not the','isn t the','wasn t the','not a member','not related','unrelated']::text[]),
    'near',to_jsonb(array['not','never','neither','nor','different','another','unlike','distinct','mistaken','mistakenly','confused','confuse','confusion','isn t','wasn t','aren t','weren t','doesn t','don t','didn t','hasn t','haven t','hadn t','can t','couldn t','won t','wouldn t','shouldn t','ain t','other than','rather than','as opposed to','instead of']::text[]),
    'preName',to_jsonb(array['named','called','dubbed','surnamed','other','second']::text[]),
    'document',to_jsonb(array['namesake','namesakes','no relation','same name','not to be confused','also named','also called']::text[]),
    'title',to_jsonb(array['leader','boss','chief','head','chair','chairperson','chairman','chairwoman','deputy','president','vice','member','members','spokesperson','spokesman','spokeswoman','secretary','general','treasurer','organiser','organizer','founder','cofounder','co','director','manager','convenor','convener','coordinator','commissioner','minister','mec','mayor','councillor','mp','mpl','official','officials','officer','investigator','advocate','counsel','judge','ceo','executive','representative','delegate','acting','interim','senior','national','provincial','regional','former','s','mr','mrs','ms','dr','prof','adv','hon','rev']::text[]),
    'connectors',to_jsonb(array['of','at','for','from','in','on','with']::text[]),
    'copulas',to_jsonb(array['is','was','has been','had been','remains','became','serves as','served as']::text[]),
    'quantifiers',to_jsonb(array['a','an','the','one of the','one of','among the','among']::text[]),
    'numberWords',to_jsonb(array['two','three','four','five','six','seven','eight','nine','ten']::text[]),
    'functionWords',to_jsonb(array['and','or','but','said','says','say','that','by','with','to','for','from','of','at','in','on','as','when','while','after','before','told','tells','asked','according','where','if','because','so','then','also','both']::text[]),
    'nearTokens',4,
    'anchorGap',2,
    'grammarVersion','person-attachment-grammar-v1');
$$;

-- True when p_cue occurs in p_tokens starting at zero-based position p_start.
create or replace function public.person_mention_tokens_at(p_tokens text[], p_start integer, p_cue text[])
returns boolean language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select p_start>=0 and cardinality(p_cue)>0 and p_start+cardinality(p_cue)<=cardinality(p_tokens)
    and p_tokens[p_start+1:p_start+cardinality(p_cue)]=p_cue;
$$;

-- Grammar tokens: 'w'||cap(0/1)||ascii-lowered word, or 's'||separator.
create or replace function public.person_mention_grammar_tokens(p_value text)
returns text[] language plpgsql immutable strict security invoker set search_path=pg_catalog,public as $$
declare value text:=normalize(p_value,NFKC); c text; code integer; word text:=''; result text[]:=array[]::text[]; i integer; first text;
begin
  for i in 1..length(value)+1 loop
    c:=case when i<=length(value) then substring(value from i for 1) else null end;
    code:=case when c is null then null else ascii(c) end;
    if c is not null and (c ~ '^[A-Za-z0-9]$' or (code>=192 and code not in (215,247,65279)
      and not (code between 8192 and 11263) and not (code between 12288 and 12351))) then
      word:=word||c; continue;
    end if;
    if word<>'' then
      first:=substring(word from 1 for 1);
      result:=result||(('w'||case when first ~ '^[A-Z]$' or (ascii(first)>=192 and substring(normalize(first,NFD) from 1 for 1) ~ '^[A-Z]$')
        then '1' else '0' end||translate(word,'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz'))::text);
      word:='';
    end if;
    if c in (',','(',')',':',chr(8211),chr(8212)) then result:=result||('s'||c); end if;
  end loop;
  return result;
end;
$$;

-- Lowered words of a phrase, as a jsonb array.
create or replace function public.person_mention_grammar_words(p_value text)
returns jsonb language sql immutable strict security invoker set search_path=pg_catalog,public as $$
  select coalesce(jsonb_agg(substring(t from 3) order by n),'[]'::jsonb)
  from unnest(public.person_mention_grammar_tokens(p_value)) with ordinality u(t,n) where left(t,1)='w';
$$;

-- Zero-based: the token at p_index is a word (in p_list when given).
create or replace function public.person_mention_grammar_is_word(p_tokens text[], p_index integer, p_list jsonb)
returns boolean language sql immutable security invoker set search_path=pg_catalog,public as $$
  select coalesce(p_index>=0 and p_index<cardinality(p_tokens) and left(p_tokens[p_index+1],1)='w'
    and (p_list is null or p_list ? substring(p_tokens[p_index+1] from 3)),false);
$$;

create or replace function public.person_mention_grammar_cap(p_tokens text[], p_index integer)
returns boolean language sql immutable security invoker set search_path=pg_catalog,public as $$
  select public.person_mention_grammar_is_word(p_tokens,p_index,null) and substring(p_tokens[p_index+1] from 2 for 1)='1';
$$;

-- Zero-based: p_words (jsonb array of lowered words) occurs as consecutive words from p_start.
create or replace function public.person_mention_grammar_words_at(p_tokens text[], p_start integer, p_words jsonb)
returns boolean language sql immutable security invoker set search_path=pg_catalog,public as $$
  select p_start>=0 and jsonb_array_length(p_words)>0 and p_start+jsonb_array_length(p_words)<=cardinality(p_tokens)
    and not exists(select 1 from jsonb_array_elements_text(p_words) with ordinality w(value,n)
      where left(p_tokens[p_start+n::integer],1)<>'w' or substring(p_tokens[p_start+n::integer] from 3)<>w.value);
$$;

create or replace function public.person_mention_grammar_anchor_at(p_tokens text[], p_start integer, p_anchors jsonb)
returns boolean language sql immutable security invoker set search_path=pg_catalog,public as $$
  select exists(select 1 from jsonb_array_elements(p_anchors) a(words) where public.person_mention_grammar_words_at(p_tokens,p_start,a.words));
$$;

-- F2 from index 0 of the tokens after the name.
create or replace function public.person_mention_grammar_apposition(p_after text[], p_anchors jsonb)
returns boolean language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare lexicon jsonb:=public.person_mention_attachment_lexicon(); det integer; base integer; titles integer; at_index integer;
begin
  if coalesce(p_after[1],'') not in ('s,','s(') then return false; end if;
  for det in 0..1 loop
    continue when det=1 and not public.person_mention_grammar_is_word(p_after,1,'["a","an","the"]'::jsonb);
    base:=1+det;
    for titles in 0..3 loop
      exit when titles>0 and not public.person_mention_grammar_is_word(p_after,base+titles-1,lexicon->'title');
      at_index:=base+titles;
      if public.person_mention_grammar_anchor_at(p_after,at_index,p_anchors) then return true; end if;
      if public.person_mention_grammar_is_word(p_after,at_index,lexicon->'connectors') then
        if public.person_mention_grammar_anchor_at(p_after,at_index+1,p_anchors) then return true; end if;
        if public.person_mention_grammar_is_word(p_after,at_index+1,'["the"]'::jsonb)
          and public.person_mention_grammar_anchor_at(p_after,at_index+2,p_anchors) then return true; end if;
      end if;
    end loop;
  end loop;
  return false;
end;
$$;

-- Returns 'conflict', 'attached' or 'none' under the attachment grammar.
create or replace function public.person_mention_grammar_attachment(p_before text, p_after text, p_anchors text[])
returns text language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare lexicon jsonb:=public.person_mention_attachment_lexicon(); b text[]; a text[]; anchors jsonb; appositive boolean;
  close_index integer; open_index integer; first text; is_role boolean; has_anchor boolean; comma integer; end_index integer;
  titles integer; anchor jsonb; copula jsonb; quantifier jsonb; quantifiers jsonb; after_quantifier integer; num integer;
  base integer; gap integer; idx integer; ok boolean; next_index integer; skipped integer; descriptor boolean; k integer;
begin
  b:=public.person_mention_grammar_tokens(coalesce(p_before,''));
  a:=public.person_mention_grammar_tokens(coalesce(p_after,''));
  select coalesce(jsonb_agg(w order by n),'[]'::jsonb) into anchors
    from unnest(coalesce(p_anchors,array[]::text[])) with ordinality u(value,n),
      lateral (select public.person_mention_grammar_words(coalesce(u.value,'')) w) x
    where jsonb_array_length(x.w)>0;
  appositive:=public.person_mention_grammar_apposition(a,anchors);
  if coalesce(a[1],'') in ('s,','s(') then
    close_index:=1;
    while close_index<cardinality(a) and left(a[close_index+1],1)='w' loop close_index:=close_index+1; end loop;
    if close_index>1 then
      first:=a[2];
      is_role:=substring(first from 3) in ('a','an','the') or lexicon->'title' ? substring(first from 3)
        or (substring(first from 2 for 1)='1' and close_index<cardinality(a)
          and exists(select 1 from unnest(a[2:close_index]) t where substring(t from 2 for 1)='0' and substring(t from 3) !~ '^[0-9]+$'));
      if is_role and not appositive then return 'conflict'; end if;
    end if;
  end if;
  if cardinality(b)>0 and b[cardinality(b)]='s,' then
    open_index:=cardinality(b)-2;
    while open_index>=0 and left(b[open_index+1],1)='w' loop open_index:=open_index-1; end loop;
    if cardinality(b)-1>open_index+1 then
      has_anchor:=false;
      for idx in 0..(cardinality(b)-1)-(open_index+1)-1 loop
        if public.person_mention_grammar_anchor_at(b[open_index+2:cardinality(b)-1],idx,anchors) then has_anchor:=true; end if;
      end loop;
      if substring(b[open_index+2] from 3) in ('a','an','the') and not has_anchor then return 'conflict'; end if;
    end if;
  end if;
  for comma in 0..1 loop
    end_index:=cardinality(b)-comma;
    continue when comma=1 and coalesce(b[cardinality(b)],'')<>'s,';
    for titles in 0..3 loop
      exit when titles>0 and not public.person_mention_grammar_is_word(b,end_index-titles,lexicon->'title');
      for anchor in select value from jsonb_array_elements(anchors) loop
        if public.person_mention_grammar_words_at(b,end_index-titles-jsonb_array_length(anchor),anchor) then return 'attached'; end if;
      end loop;
    end loop;
  end loop;
  if appositive then return 'attached'; end if;
  quantifiers:='[[]]'::jsonb||coalesce((select jsonb_agg(public.person_mention_grammar_words(q) order by n)
    from jsonb_array_elements_text(lexicon->'quantifiers') with ordinality x(q,n)),'[]'::jsonb);
  for copula in select public.person_mention_grammar_words(value) from jsonb_array_elements_text(lexicon->'copulas') loop
    continue when not public.person_mention_grammar_words_at(a,0,copula);
    for quantifier in select value from jsonb_array_elements(quantifiers) loop
      after_quantifier:=jsonb_array_length(copula)+jsonb_array_length(quantifier);
      continue when jsonb_array_length(quantifier)>0 and not public.person_mention_grammar_words_at(a,jsonb_array_length(copula),quantifier);
      for num in 0..1 loop
        continue when num=1 and not (public.person_mention_grammar_is_word(a,after_quantifier,null)
          and (substring(a[after_quantifier+1] from 3) ~ '^[0-9]+$' or lexicon->'numberWords' ? substring(a[after_quantifier+1] from 3)));
        base:=after_quantifier+num;
        for titles in 0..2 loop
          exit when titles>0 and not public.person_mention_grammar_is_word(a,base+titles-1,lexicon->'title');
          if public.person_mention_grammar_anchor_at(a,base+titles,anchors) then return 'attached'; end if;
        end loop;
      end loop;
    end loop;
  end loop;
  descriptor:=cardinality(b)>0 and left(b[cardinality(b)],1)='w' and substring(b[cardinality(b)] from 2 for 1)='0'
    and not (lexicon->'functionWords' ? substring(b[cardinality(b)] from 3))
    and not (lexicon->'title' ? substring(b[cardinality(b)] from 3));
  if not descriptor then
    for gap in 1..2 loop
      ok:=true;
      for k in 0..gap-1 loop
        if not public.person_mention_grammar_is_word(a,k,null) or public.person_mention_grammar_cap(a,k) then ok:=false; end if;
      end loop;
      continue when not ok;
      for anchor in select value from jsonb_array_elements(anchors) loop
        continue when not public.person_mention_grammar_words_at(a,gap,anchor);
        next_index:=gap+jsonb_array_length(anchor); skipped:=0;
        while skipped<2 and public.person_mention_grammar_is_word(a,next_index,null) and not public.person_mention_grammar_cap(a,next_index) loop
          next_index:=next_index+1; skipped:=skipped+1;
        end loop;
        if not (public.person_mention_grammar_cap(a,next_index) and public.person_mention_grammar_cap(a,next_index+1)) then return 'attached'; end if;
      end loop;
    end loop;
  end if;
  return 'none';
end;
$$;

-- Returns null when a reviewed anchor is attached to the mention [p_start,p_end), otherwise the deferral reason.
create or replace function public.person_mention_attachment(p_text text, p_start integer, p_end integer, p_anchors text[])
returns text language plpgsql immutable security invoker set search_path=pg_catalog,public as $$
declare n integer; window_start integer:=0; window_end integer; i integer; before_text text; after_text text;
  whole_text text; lexicon jsonb:=public.person_mention_attachment_lexicon();
  before_tokens text[]; after_tokens text[]; clause_tokens text[]; cue text[]; cue_value text; anchor_tokens text[];
  near_tokens integer:=(lexicon->>'nearTokens')::integer; anchor_gap integer:=(lexicon->>'anchorGap')::integer;
  j integer; gap integer; anchor_value text; grammar text;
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
  before_tokens:=coalesce(string_to_array(nullif(public.person_mention_cue_text(before_text),''),' '),array[]::text[]);
  after_tokens:=coalesce(string_to_array(nullif(public.person_mention_cue_text(after_text),''),' '),array[]::text[]);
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
  grammar:=public.person_mention_grammar_attachment(before_text,after_text,p_anchors);
  return case grammar when 'conflict' then 'person_context_conflict' when 'attached' then null else 'person_context_not_attached' end;
end;
$$;

revoke all on function public.person_mention_tokens_at(text[],integer,text[]) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_tokens(text) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_words(text) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_is_word(text[],integer,jsonb) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_cap(text[],integer) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_words_at(text[],integer,jsonb) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_anchor_at(text[],integer,jsonb) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_apposition(text[],jsonb) from public,anon,authenticated;
revoke all on function public.person_mention_grammar_attachment(text,text,text[]) from public,anon,authenticated;
grant execute on function public.person_mention_tokens_at(text[],integer,text[]) to service_role;
grant execute on function public.person_mention_grammar_tokens(text) to service_role;
grant execute on function public.person_mention_grammar_words(text) to service_role;
grant execute on function public.person_mention_grammar_is_word(text[],integer,jsonb) to service_role;
grant execute on function public.person_mention_grammar_cap(text[],integer) to service_role;
grant execute on function public.person_mention_grammar_words_at(text[],integer,jsonb) to service_role;
grant execute on function public.person_mention_grammar_anchor_at(text[],integer,jsonb) to service_role;
grant execute on function public.person_mention_grammar_apposition(text[],jsonb) to service_role;
grant execute on function public.person_mention_grammar_attachment(text,text,text[]) to service_role;

commit;
