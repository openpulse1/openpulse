"""Offline checks for allocation evidence, ambiguity and checkpoint recovery."""

import importlib.util
import fcntl
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SPEC = importlib.util.spec_from_file_location("trial", Path(__file__).with_name("entity-allocation-trial.py"))
TRIAL = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TRIAL)
VERIFY_SPEC = importlib.util.spec_from_file_location("trial_verifier", Path(__file__).with_name("verify-entity-allocation-trial.py"))
VERIFIER = importlib.util.module_from_spec(VERIFY_SPEC)
VERIFY_SPEC.loader.exec_module(VERIFIER)


def entity(identifier, name, aliases=None):
    return {"id": identifier, "name": name, "type": "person", "metadata": {"aliases": aliases or []}}


class AllocationTests(unittest.TestCase):
    def audit(self, text, entities, scopes=None):
        return TRIAL.audit_passage(text, scopes or [(0, len(text))], TRIAL.RULES.entity_matchers(entities))

    def test_unfamiliar_name_retains_exact_evidence_without_creating_identity(self):
        text = "Justice Lindiwe Dlamini testified."
        rows = self.audit(text, [entity("a", "Other Person")])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["text"], "Lindiwe Dlamini")
        self.assertEqual(text[rows[0]["start_char"]:rows[0]["end_char"]], rows[0]["text"])
        self.assertEqual(rows[0]["identity_status"], "unresolved")
        self.assertNotIn("entity_id", rows[0])

    def test_duplicate_names_abstain_regardless_of_input_order(self):
        entities = [entity("a", "Lindiwe Dlamini"), entity("b", "Lindiwe Dlamini")]
        text = "Justice Lindiwe Dlamini testified."
        rows = self.audit(text, entities)
        self.assertEqual(rows, self.audit(text, entities[::-1]))
        self.assertEqual(rows[0]["decision"], "ambiguous_identity")
        self.assertEqual(rows[0]["candidate_ids"], ["a", "b"])

    def test_partial_person_names_and_topic_keywords_never_allocate(self):
        row = {**entity("a", "Jacob Zuma", ["Jacob"]), "keywords": ["water"]}
        self.assertEqual(self.audit("Jacob discussed water.", [row]), [])

    def test_longer_name_does_not_allocate_to_known_prefix(self):
        rows = self.audit("Mr John Smith Jones testified.", [entity("a", "John Smith")])
        self.assertNotIn("existing_identity_match_proposal", [row["decision"] for row in rows])
        self.assertIn("unresolved_surface_form", [row["decision"] for row in rows])

    def test_source_units_exclude_headers_and_gaps(self):
        text = "John Smith\nreal text\nJohn Smith\nother text"
        scopes = [(11, 20), (32, len(text))]
        self.assertEqual(self.audit(text, [entity("a", "John Smith")], scopes), [])

    def test_place_name_does_not_establish_person(self):
        self.assertEqual(self.audit("John Smith Local Municipality", [entity("a", "John Smith")]), [])

    def test_untitled_names_are_not_reported_as_proven_absence(self):
        self.assertEqual(self.audit("Lindiwe Dlamini testified.", [entity("a", "Other Person")]), [])

    def test_real_geography_labels_do_not_create_people(self):
        rows = self.audit("Geography: MP316 : Dr JS Moroka | Population: 100", [entity("a", "Other Person")])
        self.assertEqual([r["decision"] for r in rows], ["place_reference_not_person"])

    def test_document_titles_and_possessives_are_not_names(self):
        rows = self.audit("Mr Agrizzi's Initial Affidavit. Justice RMM Zondo Acting Chief Justice.", [entity("a", "Other Person")])
        self.assertEqual([r["text"] for r in rows], ["RMM Zondo"])

    def test_donor_field_stops_before_date_and_amount(self):
        rows = self.audit("Donor: FRIEDRICH NAUMANN FOUNDATION. Receipt date (DD/MM/YYYY): 28/06/2021. Amount as printed: R 1.", [entity("a", "Other Person")])
        self.assertEqual([r["text"] for r in rows], ["FRIEDRICH NAUMANN FOUNDATION"])

    def test_generated_identifier_cannot_establish_institution_mention(self):
        institution = {"id": "iec", "name": "IEC", "type": "institution", "metadata": {}}
        text = "Source row: PROVISIONAL-IEC-FUNDING:p1:t1:r1. Section 9(1).\nDonor: SOME COMPANY. Receipt date: unknown."
        rows = self.audit(text, [institution])
        self.assertNotIn("existing_identity_match_proposal", [r["decision"] for r in rows])
        text += "\nThe IEC published the report."
        rows = self.audit(text, [institution])
        self.assertEqual(len([r for r in rows if r["decision"] == "existing_identity_match_proposal"]), 1)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.release = self.root / "release.json"
        self.entities = self.root / "entities.json"
        self.entities.write_text(json.dumps({"schema_version": "entity_identity_snapshot_v1", "entities": [entity("a", "John Smith")]}))
        self.manifest = {"schema_version": "document_chunk_release_v1", "artifacts": {}, "documents": []}
        for i, text in enumerate(["Mr John Smith testified.", "Justice Lindiwe Dlamini testified."]):
            path = self.root / f"chunks-{i}.json"
            path.write_text(json.dumps({"chunks": [{"index": 0, "text": text, "sha256": TRIAL.digest(text.encode()), "page_start": 1, "page_end": 1}]}))
            ref = {"path": path.name, "sha256": TRIAL.digest(path.read_bytes())}
            self.manifest["artifacts"][path.name] = ref
            self.manifest["documents"].append({"source_id": str(i), "identity": str(i), "format": "legacy_json", "chunk_count": 1,
                                               "source": {"pages": 1, "sha256": str(i) * 64}, "chunks": ref})
        self.release.write_text(json.dumps(self.manifest))

    def run_trial(self, **kwargs):
        return TRIAL.run(self.release, TRIAL.digest(self.release.read_bytes()), self.entities,
                         TRIAL.digest(self.entities.read_bytes()), self.root / "out", **kwargs)

    def test_resume_and_replay_produce_identical_outputs(self):
        first = self.run_trial(max_documents=1)
        self.assertEqual(first["status"], "checkpointed")
        second = self.run_trial(max_documents=1)
        self.assertEqual(second["status"], "complete")
        self.assertEqual(second["sampled_passages"], 2)
        before = (self.root / "out/passages.jsonl").read_bytes()
        replay = self.run_trial()
        self.assertEqual(replay["documents_processed_this_run"], 0)
        self.assertEqual(before, (self.root / "out/passages.jsonl").read_bytes())
        self.assertEqual(replay["database_writes"], 0)
        self.assertIsNone(replay["precision"])

    def test_changed_snapshot_refuses_checkpoint_reuse(self):
        self.run_trial(max_documents=1)
        data = json.loads(self.entities.read_text())
        data["entities"][0]["name"] = "Another Person"
        self.entities.write_text(json.dumps(data))
        with self.assertRaisesRegex(ValueError, "CHECKPOINT_BINDING_MISMATCH"):
            self.run_trial()

    def test_corrupt_artifact_fails_and_can_resume_after_restoration(self):
        path = self.root / "chunks-1.json"
        original = path.read_bytes()
        path.write_text("corrupted")
        with self.assertRaisesRegex(ValueError, "ARTIFACT_HASH_MISMATCH"):
            self.run_trial()
        path.write_bytes(original)
        result = self.run_trial()
        self.assertEqual(result["documents_processed_this_run"], 1)
        self.assertEqual(result["sampled_passages"], 2)

    def test_content_hash_checked_even_if_artifact_rebound(self):
        path = self.root / "chunks-0.json"
        rows = json.loads(path.read_text())
        rows["chunks"][0]["text"] = "changed"
        path.write_text(json.dumps(rows))
        self.manifest["artifacts"][path.name]["sha256"] = TRIAL.digest(path.read_bytes())
        self.release.write_text(json.dumps(self.manifest))
        with self.assertRaisesRegex(ValueError, "PASSAGE_HASH_MISMATCH"):
            self.run_trial()

    def test_cli_returns_failure_for_incorrect_binding(self):
        result = subprocess.run([sys.executable, str(Path(TRIAL.__file__)), "--release", str(self.release),
                                 "--release-sha256", "0" * 64, "--entities", str(self.entities),
                                 "--entities-sha256", TRIAL.digest(self.entities.read_bytes()),
                                 "--output", str(self.root / "out")], capture_output=True, text=True)
        self.assertEqual(result.returncode, 2)
        self.assertIn("INPUT_HASH_MISMATCH", result.stderr)
        self.assertFalse((self.root / "out").exists())

    def test_sampling_covers_endpoints(self):
        self.assertEqual(TRIAL.selected_indices(1000, 3), [0, 499, 999])

    def test_concurrent_runner_is_refused(self):
        output = self.root / "out"
        output.mkdir()
        with (output / ".lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(ValueError, "TRIAL_ALREADY_RUNNING"):
                self.run_trial()

    def test_source_provenance_and_output_digests_survive_export(self):
        self.manifest["documents"][0].update(source_url="https://example.org/report", publication_date="2020-01-01")
        self.release.write_text(json.dumps(self.manifest))
        result = self.run_trial()
        rows = [json.loads(line) for line in (self.root / "out/passages.jsonl").read_text().splitlines()]
        self.assertEqual(rows[0]["source_url"], "https://example.org/report")
        self.assertEqual(rows[0]["publication_date"], "2020-01-01")
        self.assertEqual(result["output_sha256"]["passages.jsonl"], TRIAL.digest((self.root / "out/passages.jsonl").read_bytes()))

    def test_independent_verification_never_grants_client_visibility(self):
        self.run_trial()
        result = VERIFIER.verify(self.release, self.root / "out")
        self.assertEqual(result["passages_verified"], 2)
        self.assertFalse(result["client_publication_eligible"])
        self.assertFalse(result["semantic_accuracy_verified"])

    def test_rehashed_fabricated_evidence_fails_independent_verification(self):
        self.run_trial()
        path = self.root / "out/passages.jsonl"
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        rows[0]["observations"][0]["text"] = "Fabricated Name"
        path.write_text("".join(json.dumps(row) + "\n" for row in rows))
        report_path = self.root / "out/report.json"
        report = json.loads(report_path.read_text())
        report["output_sha256"]["passages.jsonl"] = TRIAL.digest(path.read_bytes())
        report_path.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError, "EVIDENCE_SPAN"):
            VERIFIER.verify(self.release, self.root / "out")

    def test_omitted_document_cannot_claim_complete(self):
        self.run_trial(max_documents=1)
        report_path = self.root / "out/report.json"
        report = json.loads(report_path.read_text())
        report["status"] = "complete"
        report_path.write_text(json.dumps(report))
        with self.assertRaisesRegex(ValueError, "DOCUMENT_COVERAGE"):
            VERIFIER.verify(self.release, self.root / "out")


if __name__ == "__main__":
    unittest.main()
