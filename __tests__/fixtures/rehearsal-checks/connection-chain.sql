-- One evidence connection on that person, with a dependant chain nine deep.
-- Fixture only: the connection guard (which validates the full proof) is disabled while seeding.
alter table public.entity_evidence_connections disable trigger entity_evidence_connections_immutable;
begin;
do $$
declare k text := public.entity_connection_pair_hash('za-verified-people', 'person:00000000-0000-4000-8000-0000000000a1');
  o text := repeat('5', 64); c text := repeat('6', 64); a text := '10000000-0000-4000-8000-000000000001';
begin
  insert into public.entity_discovery_observations(id, source_identity, content_sha256, normalized_name, payload)
    values (o, 'articles', repeat('7', 64), 'synthetic person one', '{"state": "unresolved", "clientVisible": false}');
  insert into public.entity_evidence_connections(id, observation_id, identity_key, allocation_version_id, published_at, source_identity, source_record_id, body)
    values (c, o, k, repeat('1', 64), '2026-11-01T00:00:00Z', 'articles', a, jsonb_build_object('id', c, 'observationId', o, 'identityKey', k,
      'allocationVersionId', repeat('1', 64), 'sourceIdentity', 'articles', 'sourceRecordId', a, 'publishedAt', '2026-11-01T00:00:00Z'));
  -- A dependant chain nine deep from the connection (connections derived from connections),
  -- with three cached answers on its last link.
  insert into public.entity_dependencies(dependent_kind, dependent_id, depends_on_kind, depends_on_id)
    select 'evidence_connection', 'derived-' || i, 'evidence_connection', case when i = 1 then c else 'derived-' || (i - 1) end
      from generate_series(1, 9) i
    union all select 'answer_cache', 'answer-' || j, 'evidence_connection', 'derived-9' from generate_series(1, 3) j;
end $$;
commit;
alter table public.entity_evidence_connections enable trigger entity_evidence_connections_immutable;
