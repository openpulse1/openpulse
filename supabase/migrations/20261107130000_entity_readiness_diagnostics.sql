-- Person-read failure diagnostics carry only an allowlisted code, the SQLSTATE and an opaque
-- correlation id. Exception text can hold personal or source content, so it no longer enters the
-- returned envelopes or the server log. Each function below is the 20261017010000 definition with
-- only that change; create or replace keeps the existing grants. One transaction: it applies wholly or not at all.

begin;

-- A finite set of known codes; identity and receipt codes may carry one validated hash. The list equals
-- PERSON_FAILURE_CODES in lib/entities/person-readiness.ts, which a parity test checks.
create or replace function public.person_read_failure_code(p_message text)
returns text language sql immutable set search_path=pg_catalog as $$
  select case
    when p_message is null or length(p_message)>200 then 'PERSON_READ_FAILED'
    when p_message=any(array[
    'ALLOCATION_PROOF_REQUIRED','AUTHORITY_BINDING_COUNT_MISMATCH','AUTHORITY_BINDING_FAILED',
    'CANONICAL_AUTHORITY_PROOF_REQUIRED','CANONICAL_IDENTITY_CONTEXT_INCOMPLETE',
    'CANONICAL_IDENTITY_READ_FAILED','CONNECTION_ARCHIVE_UNAVAILABLE','CONNECTION_BINDINGS_UNAVAILABLE',
    'CONNECTION_BINDING_CONFLICT','CONNECTION_BINDING_READ_FAILED','CONNECTION_ENTITY_MISMATCH',
    'CONNECTION_ENTITY_READ_FAILED','CONNECTION_LOOKUP_FAILED','CONNECTION_REGISTER_CHANGED',
    'CONNECTION_REGISTER_UNAVAILABLE','CONNECTION_SURFACE_LIMIT','CONNECTION_TIMESTAMP_INVALID',
    'DIRECTORY_SEARCH_FAILED','DISCOVERY_INPUT_TOO_LARGE','DISCOVERY_SCAN_DEADLINE','ENTITY_NOT_IN_REQUEST',
    'EVIDENCE_BATCH_TOO_LARGE','EVIDENCE_STORAGE_COUNT_MISMATCH','EVIDENCE_STORAGE_FAILED',
    'INSTITUTION_REGISTER_UNAVAILABLE','INVALID_AUTHORITY_BINDING_BATCH','INVALID_ENTITY_EVIDENCE_REQUEST',
    'INVALID_EVIDENCE_CURSOR','INVALID_EVIDENCE_LOOKUP','INVALID_PERSON_READINESS_REQUEST',
    'INVALID_QUERY_CONTEXT_REQUEST','INVALID_STORED_OBSERVATION','OBSERVATION_LOOKUP_FAILED',
    'OBSERVATION_SOURCE_UNAVAILABLE','PERSON_ACCEPTANCE_CLOCK_INVALID','PERSON_ALIAS_PROOF_REQUIRED',
    'PERSON_ARCHIVE_LIMIT','PERSON_CANONICAL_IDENTITY_CHANGED','PERSON_CANONICAL_ID_CHANGED',
    'PERSON_CANONICAL_STATE_CHANGED','PERSON_CENSUS_INCOMPLETE','PERSON_CONNECTION_OWNER_MISSING',
    'PERSON_CORRESPONDENCE_PROOF_REQUIRED','PERSON_DISTINCT_REVIEW_REQUIRED','PERSON_DUPLICATE_IDENTITY',
    'PERSON_FULL_NAME_REQUIRED','PERSON_HYDRATION_DIAGNOSTICS_INVALID','PERSON_IDENTITY_CHECKS_REQUIRED',
    'PERSON_IDENTITY_PROOF_STALE','PERSON_IDENTITY_PUBLICATION_MISMATCH',
    'PERSON_LEGACY_RECONCILIATION_REQUIRED','PERSON_NAME_REQUIRES_RESOLUTION','PERSON_PUBLICATION_CHANGED',
    'PERSON_PUBLICATION_CURSOR_INVALID','PERSON_PUBLICATION_HEAD_MISMATCH','PERSON_PUBLICATION_HEAD_MISSING',
    'PERSON_PUBLICATION_NOT_READABLE','PERSON_PUBLICATION_PAGE_INVALID','PERSON_PUBLICATION_PAGE_UNAVAILABLE',
    'PERSON_PUBLICATION_PROOF_UNAVAILABLE','PERSON_PUBLISHER_POLICY_REQUIRED','PERSON_QUERY_CONTEXT_LIMIT',
    'PERSON_READINESS_DIAGNOSTICS_INVALID','PERSON_READINESS_INVALID','PERSON_READINESS_UNAVAILABLE',
    'PERSON_READ_DEADLINE_EXCEEDED','PERSON_READ_FAILED','PERSON_READ_INCOMPLETE','PERSON_READ_UNAVAILABLE',
    'PERSON_RECEIPT_MANIFEST_INVALID','PERSON_REGISTER_DIAGNOSTICS_INVALID',
    'PERSON_REGISTER_DIAGNOSTICS_UNAVAILABLE','PERSON_REGISTER_READ_FAILED','PERSON_RESEARCH_PROOF_REQUIRED',
    'PERSON_SOURCE_STALE_OR_FUTURE','QUERY_CONTEXT_EXPIRED','QUERY_CONTEXT_READ_FAILED',
    'QUERY_CONTEXT_TOO_LARGE','QUERY_CONTEXT_UNAVAILABLE','REGISTER_ARCHIVE_UNAVAILABLE',
    'REGISTER_INDEX_MISMATCH','REGISTER_LOOKUP_FAILED','REGISTER_POLICY_NOT_APPROVED',
    'REGISTER_STORAGE_FAILED','REGISTER_VERSION_MISMATCH'
    ]::text[]) then p_message
    when p_message ~ '^(PERSON_LEGACY_RECONCILIATION_REQUIRED|PERSON_IDENTITY_PUBLICATION_MISMATCH|PERSON_IDENTITY_PROOF_STALE)(: identity |:)[a-f0-9]{64}$'
      then p_message
    when p_message ~ '^(PERSON_PUBLICATION_HEAD_MISSING|PERSON_PUBLICATION_HEAD_MISMATCH|PERSON_RECEIPT_MANIFEST_INVALID)(: receipt |:)[a-f0-9]{64}$'
      then p_message
    else 'PERSON_READ_FAILED'
  end
$$;
revoke all on function public.person_read_failure_code(text) from public,anon,authenticated;
grant execute on function public.person_read_failure_code(text) to service_role;

create or replace function public.person_publication_readiness_status(p_after text default null,p_limit integer default 100)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb; failure_state text; failure_message text; failure_id text;
begin
  result:=public.person_publication_readiness(p_after,p_limit);
  if result->>'state'='unreconciled' or coalesce((result->>'diagnosticCount')::bigint,0)>0
    or coalesce((result->>'registerDiagnosticCount')::bigint,0)>0 then
    raise log 'PERSON_READINESS_DIAGNOSTIC: %',result;
  end if;
  return result;
exception when others then
  get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
  failure_message:=public.person_read_failure_code(failure_message); failure_id:=gen_random_uuid()::text;
  result:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
    'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id));
  raise log 'PERSON_READINESS_DIAGNOSTIC: %',result;
  return result;
end;
$$;

create or replace function public.find_person_entity_register_names_result(p_names text[],p_identity text default null)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare person_rows jsonb:='[]'::jsonb; readiness jsonb:=jsonb_build_object('state','not_requested','revision',null,'reason',null);
  diagnostic jsonb:='null'::jsonb; failure_state text; failure_message text; failure_id text;
begin
  begin
    if public.has_person_read_candidates(p_names,array[]::text[],p_identity,array[]::text[]) then
      readiness:=public.person_publication_readiness();
      if readiness->>'state'='unreconciled' then
        diagnostic:=jsonb_build_object('sqlstate',case when readiness->>'reason'='PERSON_RECEIPT_MANIFEST_INVALID' then '22023' else 'P0001' end,
          'message',readiness->>'reason'||case when readiness#>>'{registerDiagnostics,0,receiptHash}' is not null
            then ': receipt '||(readiness#>>'{registerDiagnostics,0,receiptHash}') else '' end,
          'reader','find_person_entity_register_names_result');
      else
        select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into person_rows
          from public.find_person_entity_register_names(p_names,p_identity) r;
        -- A requested invalid identity must remain visible beyond the bounded readiness page.
        select coalesce((select jsonb_build_object('sqlstate',coalesce(state.diagnostic_sqlstate,'P0001'),
          'message',case state.read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
            else 'PERSON_IDENTITY_PUBLICATION_MISMATCH' end||': identity '||state.identity_key,
          'reader','find_person_entity_register_names_result')
          from public.person_read_identity_states() state where readiness->>'state'<>'revoked' and state.read_state in ('legacy','invalid')
            and (state.identity_key=p_identity
              or exists(select 1 from public.entity_person_name_surfaces surface where surface.identity_key=state.identity_key
                and surface.normalized_name=any(p_names))
              or exists(select 1 from public.entities owner
                where public.entity_connection_pair_hash('za-verified-people','person:'||owner.id::text)=state.identity_key
                  and public.entity_connection_name(owner.name)=any(p_names)))
          order by state.identity_key limit 1),'null'::jsonb) into diagnostic;
      end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    failure_message:=public.person_read_failure_code(failure_message); failure_id:=gen_random_uuid()::text;
    person_rows:='[]'::jsonb;
    diagnostic:=jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id,'reader','find_person_entity_register_names_result');
    readiness:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id));
    raise log 'PERSON_READ_FAILED: %',diagnostic;
  end;
  return jsonb_build_object('rows',person_rows,'readiness',readiness,'diagnostic',diagnostic);
end;
$$;

create or replace function public.search_person_entity_directory_result(p_words text[])
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare person_rows jsonb:='[]'::jsonb; readiness jsonb:=jsonb_build_object('state','not_requested','revision',null,'reason',null);
  diagnostic jsonb:='null'::jsonb; failure_state text; failure_message text; failure_id text;
begin
  begin
    if public.has_person_read_candidates(array[]::text[],p_words,null,array[]::text[]) then
      readiness:=public.person_publication_readiness();
      if readiness->>'state'='unreconciled' then
        diagnostic:=jsonb_build_object('sqlstate',case when readiness->>'reason'='PERSON_RECEIPT_MANIFEST_INVALID' then '22023' else 'P0001' end,
          'message',readiness->>'reason'||case when readiness#>>'{registerDiagnostics,0,receiptHash}' is not null
            then ': receipt '||(readiness#>>'{registerDiagnostics,0,receiptHash}') else '' end,
          'reader','search_person_entity_directory_result');
      else
        select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into person_rows from public.search_person_entity_directory(p_words) r;
        select coalesce((select jsonb_build_object('sqlstate',coalesce(state.diagnostic_sqlstate,'P0001'),
          'message',case state.read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
            else 'PERSON_IDENTITY_PUBLICATION_MISMATCH' end||': identity '||state.identity_key,
          'reader','search_person_entity_directory_result')
          from public.person_read_identity_states() state where readiness->>'state'<>'revoked' and state.read_state in ('legacy','invalid')
            and (exists(select 1 from public.entity_person_name_surfaces surface where surface.identity_key=state.identity_key
                and cardinality(p_words)>0 and string_to_array(surface.normalized_name,' ') @> p_words)
              or exists(select 1 from public.entities owner
                where public.entity_connection_pair_hash('za-verified-people','person:'||owner.id::text)=state.identity_key
                  and cardinality(p_words)>0 and string_to_array(public.entity_connection_name(owner.name),' ') @> p_words))
          order by state.identity_key limit 1),'null'::jsonb) into diagnostic;
      end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    failure_message:=public.person_read_failure_code(failure_message); failure_id:=gen_random_uuid()::text;
    person_rows:='[]'::jsonb;
    diagnostic:=jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id,'reader','search_person_entity_directory_result');
    readiness:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id));
    raise log 'PERSON_READ_FAILED: %',diagnostic;
  end;
  return jsonb_build_object('rows',person_rows,'readiness',readiness,'diagnostic',diagnostic);
end;
$$;

create or replace function public.lookup_person_entity_evidence_result(p_identity_keys text[],p_limit integer default 20,p_cursor text default null)
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare person_rows jsonb:='[]'::jsonb; readiness jsonb:=jsonb_build_object('state','not_requested','revision',null,'reason',null);
  diagnostic jsonb:='null'::jsonb; failure_state text; failure_message text; failure_id text;
begin
  begin
    if exists(select 1 from unnest(p_identity_keys) key
      where public.has_person_read_candidates(array[]::text[],array[]::text[],key,array[]::text[])) then
      readiness:=public.person_publication_readiness();
      if readiness->>'state'='unreconciled' then
        diagnostic:=jsonb_build_object('sqlstate',case when readiness->>'reason'='PERSON_RECEIPT_MANIFEST_INVALID' then '22023' else 'P0001' end,
          'message',readiness->>'reason'||case when readiness#>>'{registerDiagnostics,0,receiptHash}' is not null
            then ': receipt '||(readiness#>>'{registerDiagnostics,0,receiptHash}') else '' end,
          'reader','lookup_person_entity_evidence_result');
      else
        select coalesce(jsonb_agg(to_jsonb(r)),'[]'::jsonb) into person_rows
          from public.lookup_person_entity_evidence(p_identity_keys,p_limit,p_cursor) r;
        select coalesce((select jsonb_build_object('sqlstate',coalesce(state.diagnostic_sqlstate,'P0001'),
          'message',case state.read_state when 'legacy' then 'PERSON_LEGACY_RECONCILIATION_REQUIRED'
            else 'PERSON_IDENTITY_PUBLICATION_MISMATCH' end||': identity '||state.identity_key,
          'reader','lookup_person_entity_evidence_result')
          from public.person_read_identity_states() state where readiness->>'state'<>'revoked' and state.read_state in ('legacy','invalid')
            and state.identity_key=any(p_identity_keys) order by state.identity_key limit 1),'null'::jsonb) into diagnostic;
      end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    failure_message:=public.person_read_failure_code(failure_message); failure_id:=gen_random_uuid()::text;
    person_rows:='[]'::jsonb;
    diagnostic:=jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id,'reader','lookup_person_entity_evidence_result');
    readiness:=jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id));
    raise log 'PERSON_READ_FAILED: %',diagnostic;
  end;
  return jsonb_build_object('rows',person_rows,'readiness',readiness,'diagnostic',diagnostic);
end;
$$;

create or replace function public.load_entity_query_context_v2(p_names text[],p_words text[],p_archive_versions text[],p_entity_ids text[])
returns jsonb language plpgsql stable security invoker set search_path=pg_catalog,public as $$
declare result jsonb; nonperson_result jsonb; person_result jsonb; section text; failure_state text; failure_message text; failure_id text;
begin
  nonperson_result:=public.load_nonperson_entity_query_context_v2(p_names,p_words,p_archive_versions,p_entity_ids);
  result:=nonperson_result;
  begin
    if public.has_person_read_candidates(p_names,array[]::text[],null,p_entity_ids) then
      person_result:=public.load_person_entity_query_context_v2(p_names,p_words,p_archive_versions,p_entity_ids);
      foreach section in array array['references','heads','archives','canonicals','bindings','evidence','sources'] loop
        result:=jsonb_set(result,array[section],(result->section)||(person_result->section));
      end loop;
      result:=jsonb_set(result,'{personReadiness}',person_result->'personReadiness');
      if octet_length(result::text)>16000000 then raise exception 'QUERY_CONTEXT_TOO_LARGE'; end if;
      if jsonb_array_length(result->'archives')>54 or jsonb_array_length(result->'canonicals')>51
        then raise exception 'PERSON_QUERY_CONTEXT_LIMIT'; end if;
    end if;
  exception when others then
    get stacked diagnostics failure_state=returned_sqlstate,failure_message=message_text;
    failure_message:=public.person_read_failure_code(failure_message); failure_id:=gen_random_uuid()::text;
    result:=jsonb_set(nonperson_result,'{personReadiness}',jsonb_build_object('state','unavailable','revision',null,'reason','PERSON_READ_FAILED',
      'operatorDiagnostic',jsonb_build_object('sqlstate',failure_state,'message',failure_message,'correlationId',failure_id)));
    raise log 'PERSON_READ_FAILED: %',jsonb_build_object('reader','load_entity_query_context_v2','sqlstate',failure_state,'message',failure_message,'correlationId',failure_id);
  end;
  return result;
end;
$$;

commit;
