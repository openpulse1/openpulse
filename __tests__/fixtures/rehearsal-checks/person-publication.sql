-- One accepted za-verified-people publication (revision 1) for one synthetic person.
-- Fixture only: the proof-validation guards on bindings, binding versions and name surfaces
-- are disabled while seeding, so a minimal publication can be written without a full register
-- snapshot. Readiness itself is computed by the real functions.
alter table public.entity_authority_bindings disable trigger entity_authority_bindings_immutable;
alter table public.entity_publication_binding_versions disable trigger entity_publication_versions_immutable;
alter table public.entity_person_name_surfaces disable trigger entity_person_name_surfaces_immutable;
begin;
do $$
declare e uuid := '00000000-0000-4000-8000-0000000000a1'; k text; v text := repeat('1', 64); r text := repeat('2', 64);
  b text := repeat('3', 64); nm text := 'Synthetic Person One';
begin
  k := public.entity_connection_pair_hash('za-verified-people', 'person:' || e::text);
  insert into public.entities(id, name, slug, type, metadata) values (e, nm, 'synthetic-person-one', 'person', jsonb_build_object('authorityKeys', jsonb_build_array(k)));
  insert into public.entity_register_versions(id, register_id, observed_at, collection) values (v, 'za-verified-people', now() - interval '1 hour',
    jsonb_build_object('raw', jsonb_build_object('people', jsonb_build_array(jsonb_build_object('entity', jsonb_build_object('canonical_name', nm, 'checks', '[]'::jsonb),
      'review', jsonb_build_object('canonicalId', e))))::text));
  insert into public.entity_register_names values (v, k, e::text, public.entity_connection_name(nm));
  insert into public.entity_authority_bindings(id, identity_key, entity_id, register_id, authority_id, version_id, body)
    values (b, k, e, 'za-verified-people', 'person:' || e::text, v, jsonb_build_object('id', b, 'identityKey', k, 'entityId', e, 'versionId', v));
  insert into public.entity_publication_receipts(id, request_sha256, manifest, entities_inserted, bindings_inserted, bindings_reused, connections_inserted, publication_revision)
    values (r, repeat('4', 64), jsonb_build_object('registerId', 'za-verified-people', 'versionId', v, 'identities', jsonb_build_array(k)), 1, 1, 0, 0, 1);
  insert into public.entity_publication_binding_versions values (r, k, v, jsonb_build_object('identityKey', k, 'registerId', 'za-verified-people',
    'authorityId', 'person:' || e::text, 'versionId', v, 'entityId', e));
  insert into public.entity_person_name_surfaces values (r, k, v, e, nm, public.entity_connection_name(nm), 'canonical', '[]');
  insert into public.entity_register_heads values ('za-verified-people', v, now() - interval '1 hour', false, 1);
end $$;
commit;
alter table public.entity_authority_bindings enable trigger entity_authority_bindings_immutable;
alter table public.entity_publication_binding_versions enable trigger entity_publication_versions_immutable;
alter table public.entity_person_name_surfaces enable trigger entity_person_name_surfaces_immutable;
