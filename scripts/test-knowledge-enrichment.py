"""Offline regression checks for evidence, identity ambiguity and release bindings."""
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location("enrichment", Path(__file__).with_name("prepare-knowledge-enrichment.py"))
enrichment = importlib.util.module_from_spec(spec)
spec.loader.exec_module(enrichment)
verify_spec = importlib.util.spec_from_file_location("verification", Path(__file__).with_name("verify-knowledge-enrichment.py"))
verification = importlib.util.module_from_spec(verify_spec)
verify_spec.loader.exec_module(verification)
application_spec = importlib.util.spec_from_file_location("application", Path(__file__).with_name("prepare-knowledge-enrichment-application.py"))
application = importlib.util.module_from_spec(application_spec)
application_spec.loader.exec_module(application)


def entity(identifier, name, kind="person", aliases=None):
    return {"id": identifier, "name": name, "type": kind, "metadata": {"aliases": aliases or []}}


class EvidenceTests(unittest.TestCase):
    def test_identity_matching_excludes_topic_keywords_and_single_person_names(self):
        matcher = enrichment.entity_matchers([
            entity("a", "Jacob Zuma"), entity("b", "Jacob Mamabolo"),
            {**entity("c", "Other Person"), "keywords": ["water", "Jacob"]},
        ])
        self.assertEqual(enrichment.enrich("Jacob discussed water supply.", matcher)["entities"], [])
        result = enrichment.enrich("Jacob Zuma discussed water supply in Eastern Cape.", matcher)
        self.assertEqual(result["entities"], ["Jacob Zuma"])
        self.assertEqual(result["topic_tags"], ["water_and_sanitation"])
        self.assertEqual(result["province_tags"], ["eastern_cape"])

    def test_ambiguous_aliases_abstain_independently_of_entity_order(self):
        rows = [entity("a", "Jacob Zuma", aliases=["Jacob"]), entity("b", "Jacob Mamabolo", aliases=["Jacob"])]
        # Single-person aliases are excluded rather than establishing either identity.
        self.assertEqual(enrichment.enrich("Jacob", enrichment.entity_matchers(rows))["entities"], [])
        rows = [entity("a", "Party One", "political_party", ["Shared Party"]),
                entity("b", "Party Two", "political_party", ["Shared Party"])]
        first = enrichment.enrich("Shared Party", enrichment.entity_matchers(rows))
        self.assertEqual(first, enrichment.enrich("Shared Party", enrichment.entity_matchers(rows[::-1])))
        self.assertEqual(first["entities"], [])
        self.assertEqual(first["ambiguous_entity_mentions"][0]["candidate_ids"], ["a", "b"])

    def test_acronyms_require_case_and_do_not_match_inside_other_words(self):
        matcher = enrichment.entity_matchers([entity("a", "Democratic Alliance (DA)", "political_party"),
                                             entity("b", "GOOD", "political_party")])
        self.assertEqual(enrichment.enrich("good governance and DA support", matcher)["entities"], ["Democratic Alliance (DA)"])
        self.assertEqual(enrichment.enrich("GOOD and Democratic Alliance", matcher)["entities"], ["Democratic Alliance (DA)", "GOOD"])
        self.assertEqual(enrichment.enrich("da and goodness and DANGER", matcher)["entities"], [])

    def test_provinces_exclude_person_and_directional_city_aliases(self):
        text = "George spoke north west of Johannesburg about a free state. North West and KwaZulu-Natal were named."
        result = enrichment.enrich(text, [])
        self.assertEqual(result["province_tags"], ["kwazulu_natal", "north_west"])
        self.assertNotIn("western_cape", result["province_tags"])

    def test_unicode_and_punctuation_keep_exact_passage_offsets(self):
        text = "😀 Paul O’Sullivan raised public procurement in KwaZulu-Natal."
        result = enrichment.enrich(text, enrichment.entity_matchers([entity("a", "Paul O'Sullivan")]))
        self.assertEqual(result["entities"], ["Paul O'Sullivan"])
        for group in result["evidence"].values():
            for item in group:
                self.assertEqual(text[item["start_char"]:item["end_char"]], item["text"])

    def test_generated_headers_are_excluded_from_literal_mentions(self):
        text = "IEC Election Report\nOriginal page reference\nEastern Cape drinking water"
        matcher = enrichment.entity_matchers([entity("a", "IEC", "institution")])
        start = text.index("Eastern Cape")
        result = enrichment.enrich(text, matcher, start, len(text))
        self.assertEqual(result["entities"], [])
        self.assertEqual(result["topic_tags"], ["water_and_sanitation"])
        self.assertEqual(result["province_tags"], ["eastern_cape"])
        self.assertGreaterEqual(result["evidence"]["topics"][0]["start_char"], start)

    def test_geographic_fields_do_not_tag_a_municipality_as_a_person(self):
        matcher = enrichment.entity_matchers([entity("a", "Nkosazana Dlamini-Zuma")])
        for text in ["Geography: KZN436 : Dr Nkosazana Dlamini Zuma | Population: 128565",
                     "Municipality: Dr Nkosazana Dlamini Zuma. Ward: 1.",
                     "The Nkosazana Dlamini-Zuma Local Municipality presented its budget."]:
            self.assertEqual(enrichment.enrich(text, matcher)["people_entities"], [])

    def test_geographic_name_does_not_hide_a_later_reference_to_the_person(self):
        matcher = enrichment.entity_matchers([entity("a", "Nkosazana Dlamini-Zuma")])
        text = "Municipality: Dr Nkosazana Dlamini Zuma | Population: 128565. Minister Nkosazana Dlamini-Zuma spoke."
        result = enrichment.enrich(text, matcher)
        self.assertEqual(result["people_entities"], ["Nkosazana Dlamini-Zuma"])
        self.assertGreater(result["evidence"]["entities"][0]["start_char"], text.index("Minister"))

    def test_empty_and_duplicate_entity_snapshots_are_refused(self):
        with self.assertRaisesRegex(ValueError, "EMPTY_ENTITY_SNAPSHOT"):
            enrichment.entity_matchers([])
        with self.assertRaisesRegex(ValueError, "INVALID_ENTITY_SNAPSHOT"):
            enrichment.entity_matchers([entity("a", "Some Person"), entity("a", "Other Person")])

    def test_reviewed_institution_types_do_not_inherit_the_party_bucket(self):
        rows = [entity("a", "NPA", "political_party"), entity("b", "LGE 2026", "context")]
        policy = {"schema_version": "knowledge_entity_type_policy_v1", "status": "reviewed_for_preparation",
                  "overrides": [{"entity_id": "a", "name": "NPA", "expected_type": "political_party",
                                 "enrichment_type": "institution", "source_url": "https://www.npa.gov.za/npa-mandate",
                                 "reason": "State prosecuting authority"}]}
        result = enrichment.enrich("NPA mentioned LGE 2026", enrichment.entity_matchers(rows, policy))
        self.assertEqual(result["entities"], ["NPA", "LGE 2026"])
        self.assertEqual(result["political_party_entities"], [])
        self.assertEqual(result["organization_entities"], ["NPA"])
        self.assertEqual(result["evidence"]["entities"][0]["type"], "political_party")
        self.assertEqual(result["evidence"]["entities"][0]["enrichment_type"], "institution")
        policy["overrides"][0]["expected_type"] = "person"
        with self.assertRaisesRegex(ValueError, "TYPE_POLICY_IDENTITY_MISMATCH"):
            enrichment.entity_matchers(rows, policy)


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        register = b"source_id,source_authority,factual_reliability\nKB-001,primary_party,self_reported\n"
        self.rows = [{"index": 0, "text": "Eastern Cape water supply", "sha256": enrichment.sha(b"Eastern Cape water supply"),
                      "page_start": 1, "page_end": 1}]
        self.register = self.root / "register.csv"; self.register.write_bytes(register)
        self.chunks = self.root / "chunks.json"; self.chunks.write_text(json.dumps({"chunks": self.rows}))
        self.snapshot = self.root / "entities.json"
        self.snapshot.write_text(json.dumps({"schema_version": "entity_identity_snapshot_v1", "entities": [entity("a", "Some Person")]}))
        self.release = self.root / "release.json"
        self.manifest = {"schema_version": "document_chunk_release_v1", "source_count": 1, "chunk_count": 1,
                         "registered_source_ids": ["KB-001"], "register": {"path": "register", "sha256": enrichment.sha(register)},
                         "artifacts": {"register": {"path": "register.csv", "sha256": enrichment.sha(register)},
                                       "chunks": {"path": "chunks.json", "sha256": enrichment.sha(self.chunks.read_bytes())}},
                         "documents": [{"source_id": "KB-001", "identity": "KB-001", "format": "legacy_json", "chunk_count": 1,
                                        "chunks": {"path": "chunks", "sha256": enrichment.sha(self.chunks.read_bytes())},
                                        "source": {"sha256": "a" * 64, "pages": 1}}]}
        self.write_manifest()

    def write_manifest(self):
        self.release.write_text(json.dumps(self.manifest))

    def run_prepare(self, output="out"):
        return enrichment.prepare(self.release, enrichment.sha(self.release.read_bytes()), self.snapshot,
                                  enrichment.sha(self.snapshot.read_bytes()), self.root / output)

    def verify_package(self):
        return verification.verify(self.release, enrichment.sha(self.release.read_bytes()), self.root / "out",
                                   enrichment.sha((self.root / "out/manifest.json").read_bytes()))

    def alter_proposal(self, change):
        path = self.root / "out/proposals.jsonl"
        row = json.loads(path.read_text())
        change(row)
        path.write_text(json.dumps(row) + "\n")
        manifest_file = self.root / "out/manifest.json"
        manifest = json.loads(manifest_file.read_text())
        manifest["proposal_sha256"] = enrichment.sha(path.read_bytes())
        manifest_file.write_text(json.dumps(manifest))

    def test_independent_verifier_checks_all_bound_passages(self):
        self.run_prepare()
        result = self.verify_package()
        self.assertEqual(result["status"], "all_proposal_bindings_and_spans_verified")
        self.assertEqual(result["chunks"], 1)
        self.assertEqual(result["evidence_spans"], 2)

    def test_rehashed_proposal_cannot_move_to_another_passage(self):
        self.run_prepare()
        self.alter_proposal(lambda row: row.update(chunk_index=1))
        with self.assertRaisesRegex(ValueError, "PASSAGE_BINDING"):
            self.verify_package()

    def test_rehashed_proposal_cannot_move_evidence_offsets(self):
        self.run_prepare()
        self.alter_proposal(lambda row: row["evidence"]["provinces"][0].update(start_char=1))
        with self.assertRaisesRegex(ValueError, "EVIDENCE_SPAN"):
            self.verify_package()

    def test_valid_span_cannot_claim_an_unmentioned_entity(self):
        self.run_prepare()
        def change(row):
            row["evidence"]["entities"] = [{"entity_id": "a", "name": "Some Person", "type": "person",
                                           "basis": "canonical_name", "text": "Eastern Cape", "start_char": 0, "end_char": 12}]
            row["entities"] = row["people_entities"] = ["Some Person"]
        self.alter_proposal(change)
        with self.assertRaisesRegex(ValueError, "ENTITY_IDENTITY_SURFACE"):
            self.verify_package()

    def test_independent_verifier_refuses_a_place_name_as_a_person(self):
        text = "Geography: Some Person | water supply"
        self.rows[0].update(text=text, sha256=enrichment.sha(text.encode()))
        self.chunks.write_text(json.dumps({"chunks": self.rows}))
        digest = enrichment.sha(self.chunks.read_bytes())
        self.manifest["artifacts"]["chunks"]["sha256"] = digest
        self.manifest["documents"][0]["chunks"]["sha256"] = digest
        self.write_manifest()
        self.run_prepare()
        def change(row):
            row["evidence"]["entities"] = [{"entity_id": "a", "name": "Some Person", "type": "person",
                                           "enrichment_type": "person", "type_basis": "entity_snapshot", "basis": "canonical_name",
                                           "text": "Some Person", "start_char": 11, "end_char": 22}]
            row["entities"] = row["people_entities"] = ["Some Person"]
        self.alter_proposal(change)
        with self.assertRaisesRegex(ValueError, "PLACE_NAME_IS_NOT_PERSON_REFERENCE"):
            self.verify_package()

    def test_rehashed_policy_cannot_turn_self_reported_into_official(self):
        self.run_prepare()
        self.alter_proposal(lambda row: row["source_classification"].update(source_authority="primary_official"))
        with self.assertRaisesRegex(ValueError, "SOURCE_POLICY"):
            self.verify_package()

    def test_type_policy_is_bound_and_independently_checked(self):
        path = self.root / "types.json"
        path.write_text(json.dumps({"schema_version": "knowledge_entity_type_policy_v1", "status": "reviewed_for_preparation",
                                   "overrides": [{"entity_id": "a", "name": "Some Person", "expected_type": "person",
                                                  "enrichment_type": "person", "source_url": "https://example.org/identity",
                                                  "reason": "Fixture identity classification"}]}))
        enrichment.prepare(self.release, enrichment.sha(self.release.read_bytes()), self.snapshot,
                           enrichment.sha(self.snapshot.read_bytes()), self.root / "out", path, enrichment.sha(path.read_bytes()))
        self.assertEqual(self.verify_package()["chunks"], 1)
        (self.root / "out/entity_type_policy.json").write_text("changed bytes")
        with self.assertRaisesRegex(ValueError, "TYPE_POLICY_DIGEST"):
            self.verify_package()

    def test_source_unit_scope_is_checked_independently(self):
        text = "Some Person elections\nEastern Cape water supply"
        start = text.index("Eastern Cape")
        row = {"source_id": "KB-001", "source_sha256": "a"*64, "text": text, "text_sha256": enrichment.sha(text.encode()),
               "page_start": 1, "page_end": 1, "units": [{"start_char": start, "end_char": len(text),
                                                         "text_sha256": enrichment.sha(text[start:].encode())}]}
        self.chunks.write_text(json.dumps(row)+"\n")
        digest = enrichment.sha(self.chunks.read_bytes())
        self.manifest["artifacts"]["chunks"]["sha256"] = digest
        self.manifest["documents"][0]["chunks"]["sha256"] = digest
        self.manifest["documents"][0]["format"] = "document_record_chunks_v1"
        self.write_manifest()
        self.run_prepare()
        proposal = json.loads((self.root / "out/proposals.jsonl").read_text())
        self.assertEqual(proposal["entities"], [])
        self.assertEqual(self.verify_package()["chunks"], 1)
        self.alter_proposal(lambda row: row["content_scope"].update(start_char=0))
        with self.assertRaisesRegex(ValueError, "PASSAGE_BINDING"):
            self.verify_package()

    def test_deterministic_preparation_preserves_categorical_reliability(self):
        first, second = self.run_prepare(), self.run_prepare("again")
        self.assertEqual(first["proposal_sha256"], second["proposal_sha256"])
        row = json.loads((self.root / "out/proposals.jsonl").read_text())
        self.assertEqual(row["source_classification"]["factual_reliability"], "self_reported")
        self.assertIsNone(row["numeric_reliability"]["proposed_score"])
        self.assertEqual(first["database_writes"], 0)
        self.assertEqual(first["provider_calls"], 0)

    def test_artifact_mutation_fails_and_removes_partial_output(self):
        self.chunks.write_text("changed bytes")
        with self.assertRaisesRegex(ValueError, "ARTIFACT_HASH_MISMATCH"):
            self.run_prepare()
        self.assertFalse((self.root / "out").exists())

    def test_content_mutation_and_invalid_pages_fail_even_with_new_artifact_binding(self):
        for failure in ["text", "page_end"]:
            rows = [dict(self.rows[0])]
            rows[0][failure] = "changed text" if failure == "text" else 2
            self.chunks.write_text(json.dumps({"chunks": rows}))
            digest = enrichment.sha(self.chunks.read_bytes())
            self.manifest["artifacts"]["chunks"]["sha256"] = digest
            self.manifest["documents"][0]["chunks"]["sha256"] = digest
            self.write_manifest()
            with self.assertRaisesRegex(ValueError, "CHUNK_HASH_MISMATCH|INVALID_PHYSICAL_PAGE"):
                self.run_prepare()
            self.assertFalse((self.root / "out").exists())

    def test_changed_manifest_refuses_before_output_creation(self):
        digest = enrichment.sha(self.release.read_bytes())
        self.release.write_text("{}")
        with self.assertRaisesRegex(ValueError, "RELEASE_HASH_MISMATCH"):
            enrichment.prepare(self.release, digest, self.snapshot, enrichment.sha(self.snapshot.read_bytes()), self.root / "out")
        self.assertFalse((self.root / "out").exists())

    def test_repeated_printed_records_survive_unit_boundaries(self):
        rows = [{**self.rows[0], "index": index} for index in range(501)]
        self.chunks.write_text(json.dumps({"chunks": rows}))
        digest = enrichment.sha(self.chunks.read_bytes())
        self.manifest["artifacts"]["chunks"]["sha256"] = digest
        self.manifest["documents"][0]["chunks"]["sha256"] = digest
        self.manifest["documents"][0]["chunk_count"] = 501
        self.manifest["chunk_count"] = 501
        self.write_manifest()
        result = self.run_prepare()
        proposals = [json.loads(line) for line in (self.root / "out/proposals.jsonl").read_text().splitlines()]
        self.assertEqual(result["metrics"]["chunks"], 501)
        self.assertEqual(proposals[499]["unit_id"], "KB-001-part-1")
        self.assertEqual(proposals[499]["chunk_index"], 499)
        self.assertEqual(proposals[500]["unit_id"], "KB-001-part-2")
        self.assertEqual(proposals[500]["chunk_index"], 0)

    def test_wrong_entity_snapshot_hash_and_artifact_escape_are_refused(self):
        with self.assertRaisesRegex(ValueError, "ENTITY_SNAPSHOT_HASH_MISMATCH"):
            enrichment.prepare(self.release, enrichment.sha(self.release.read_bytes()), self.snapshot, "a" * 64, self.root / "out")
        self.manifest["artifacts"]["chunks"]["path"] = "../outside.json"
        self.write_manifest()
        with self.assertRaisesRegex(ValueError, "ARTIFACT_PATH_ESCAPE"):
            self.run_prepare()
        self.assertFalse((self.root / "out").exists())

    def prepare_application(self, change=None, journal_sha=None, migration_sha=None):
        self.run_prepare()
        run_id = "8da6427a-dc0c-48cd-90cd-e7f1a17f676c"
        rows = [{"release_sha256": enrichment.sha(self.release.read_bytes()), "status": "verified_promoted",
                 "unit": "KB-001-part-1", "identity": "KB-001", "chunks": 1, "run_id": run_id,
                 "promotion": {"run_id": run_id, "chunks": 1, "promoted": True}, "target": {"rows": 1}}]
        if change:
            change(rows)
        journal = self.root / "journal.jsonl"
        journal.write_text("".join(json.dumps(row)+"\n" for row in rows))
        migration = self.root / "migration.sql"
        migration.write_text("-- Pinned offline fixture; no SQL execution.\n")
        return application.prepare(self.release, enrichment.sha(self.release.read_bytes()), self.root / "out",
                                   enrichment.sha((self.root / "out/manifest.json").read_bytes()), journal,
                                   journal_sha or enrichment.sha(journal.read_bytes()), migration,
                                   migration_sha or enrichment.sha(migration.read_bytes()), self.root / "application")

    def test_application_commands_bind_verified_runs_without_executing_sql(self):
        result = self.prepare_application()
        self.assertEqual(result["chunks"], 1)
        self.assertEqual(result["approval"], "pending")
        self.assertEqual(result["database_writes"], 0)
        self.assertEqual(result["provider_calls"], 0)
        unit = result["units"][0]
        sql = (self.root / "application" / unit["sql_file"]).read_text()
        self.assertEqual(enrichment.sha(sql.encode()), unit["sha256"])
        self.assertIn(unit["run_id"], sql)
        self.assertIn(result["package_sha256"], sql)
        self.assertIn('"package_sha256":"'+result["package_sha256"]+'"', sql)
        self.assertIn("set local role service_role;", sql)
        self.assertTrue((self.root / "application/verification.json").exists())

    def test_application_refuses_changed_journal_before_output(self):
        with self.assertRaisesRegex(ValueError, "APPLICATION_INPUT_HASH"):
            self.prepare_application(journal_sha="0"*64)
        self.assertFalse((self.root / "application").exists())

    def test_application_refuses_changed_migration_before_output(self):
        with self.assertRaisesRegex(ValueError, "APPLICATION_INPUT_HASH"):
            self.prepare_application(migration_sha="0"*64)
        self.assertFalse((self.root / "application").exists())

    def test_application_refuses_duplicate_verified_run(self):
        with self.assertRaisesRegex(ValueError, "AMBIGUOUS_VERIFIED_RUN"):
            self.prepare_application(lambda rows: rows.append(dict(rows[0])))
        self.assertFalse((self.root / "application").exists())

    def test_application_refuses_incomplete_publication_coverage(self):
        with self.assertRaisesRegex(ValueError, "APPLICATION_RUN_COVERAGE"):
            self.prepare_application(lambda rows: rows.clear())
        self.assertFalse((self.root / "application").exists())

    def test_application_refuses_unpromoted_or_mismatched_unit(self):
        with self.assertRaisesRegex(ValueError, "INVALID_VERIFIED_PROMOTION"):
            self.prepare_application(lambda rows: rows[0]["promotion"].update(promoted=False))
        self.assertFalse((self.root / "application").exists())

    def test_application_accepts_a_reconciled_lost_response_receipt(self):
        result = self.prepare_application(lambda rows: rows[0].update(promotion={"promoted": True, "replaced_chunks": 0}))
        self.assertEqual(result["chunks"], 1)
        self.assertEqual(result["approval"], "pending")

    def test_application_refuses_mismatched_verified_readback(self):
        with self.assertRaisesRegex(ValueError, "INVALID_VERIFIED_PROMOTION"):
            self.prepare_application(lambda rows: rows[0]["target"].update(rows=0))
        self.assertFalse((self.root / "application").exists())

    def test_application_refuses_wrong_source_identity(self):
        with self.assertRaisesRegex(ValueError, "APPLICATION_UNIT_BINDING"):
            self.prepare_application(lambda rows: rows[0].update(identity="KB-OTHER"))
        self.assertFalse((self.root / "application").exists())


class SourcePolicyTests(unittest.TestCase):
    def test_additional_official_sources_use_the_reviewed_issuer_and_class_policy(self):
        row = {"source_id": "KB-001", "publisher": "iec", "document_class": "party_funding_disclosure",
               "source_authority": "primary_official", "factual_reliability": "authoritative_record"}
        document = {"identity": "new-quarter", "publisher": "Electoral Commission of South Africa",
                    "document_class": "party_funding_disclosure"}
        result = enrichment.classify_source(document, [row], {"KB-001": row}, "a" * 64)
        self.assertEqual(result["source_authority"], "primary_official")
        self.assertEqual(result["policy_source_ids"], ["KB-001"])

    def test_commentary_does_not_inherit_official_authority_from_document_type(self):
        row = {"source_id": "KB-001", "publisher": "iec", "document_class": "party_funding_disclosure",
               "source_authority": "primary_official", "factual_reliability": "authoritative_record"}
        result = enrichment.classify_source({"identity": "analysis", "publisher": "My Vote Counts",
                                            "document_class": "party_funding_disclosure"}, [row], {"KB-001": row}, "a" * 64)
        self.assertIsNone(result["source_authority"])

    def test_conflicting_reviewed_profiles_require_review(self):
        rows = [{"source_id": "a", "publisher": "iec", "document_class": "report",
                 "source_authority": "primary_official", "factual_reliability": "authoritative_record"},
                {"source_id": "b", "publisher": "iec", "document_class": "report",
                 "source_authority": "independent_analysis", "factual_reliability": "independently_assessed"}]
        result = enrichment.classify_source({"identity": "new", "publisher": "Electoral Commission of South Africa",
                                            "document_class": "report"}, rows, {r["source_id"]: r for r in rows}, "a" * 64)
        self.assertEqual(result["basis"], "review_required")


if __name__ == "__main__":
    unittest.main()
