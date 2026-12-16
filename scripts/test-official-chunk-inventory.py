#!/usr/bin/env python3
"""Offline regression coverage for official chunk preparation."""
import csv
import hashlib
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

script = Path(__file__).with_name("prepare-official-chunk-inventory.py")
spec = importlib.util.spec_from_file_location("official_inventory", script)
inventory = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inventory)
register = Path(__file__).resolve().parents[1] / "docs/phase-3/canonical-source-register.csv"


def fixture(output, pages):
    raw = b"%PDF-1.7\nfixture only"
    digest = hashlib.sha256(raw).hexdigest()
    (output / "originals").mkdir(parents=True)
    (output / "originals" / (digest + ".pdf")).write_bytes(raw)
    return {
        "read_only": "on", "snapshot_at": "2026-11-25T01:00:00Z", "versions": 1,
        "documents": [{
            "source_key": "madlanga-media", "native_id": "64d91687-e729-410b-8bb1-113de521d418",
            "title": "Fixture Opening Remarks", "extraction_status": "ready_for_review",
            "parser_version": inventory.OCR_VERSION, "raw_sha256": digest,
            "metadata_sha256": "a" * 64, "current_metadata_sha256": "a" * 64, "size_bytes": len(raw),
            "source_url": inventory.SOURCE_URL, "storage_bucket": "official-source-archive",
            "storage_path": f"sha256/{digest}.pdf", "existing_title_rows": 0,
            "publication_date": None, "collected_at": "2026-11-25T00:00:00Z",
            "page_count": len(pages), "pages": pages,
            "text_sha256": hashlib.sha256(inventory.compact(pages).encode("utf-8")).hexdigest(),
        }],
    }


def gazette_fixture(output, tiers_by_title):
    """Gazette notices: one admitted per tier given, plus a second page for the same PDF."""
    (output / "originals").mkdir(parents=True)
    documents = []
    for index, (title, _tier) in enumerate(tiers_by_title):
        raw = b"%PDF-1.7\ngazette fixture " + (b"shared" if title.startswith("Dup") else str(index).encode())
        digest = hashlib.sha256(raw).hexdigest()
        (output / "originals" / (digest + ".pdf")).write_bytes(raw)
        pages = [{"physical_page": 1, "text": "The Minister publishes the notice for comment. " * 5}]
        native = f"/documents/notices/fixture-notice-{index}"
        documents.append({
            "source_key": "govza-notices", "native_id": native, "title": title, "gazette_number": f"G 5570{index}",
            "knowledge_title": f"{title} (Government Gazette G 5570{index}, 2026-11-20)",
            "extraction_status": "ready_for_review", "parser_version": "pdfjs-4.10.38-physical-pages-v2",
            "raw_sha256": digest, "metadata_sha256": "b" * 64, "current_metadata_sha256": "b" * 64,
            "size_bytes": len(raw), "source_url": "https://www.gov.za" + native,
            "storage_bucket": "official-source-archive", "storage_path": f"sha256/{digest}.pdf",
            "existing_title_rows": 0, "publication_date": "2026-11-20", "collected_at": "2026-11-21T00:00:00Z",
            "page_count": 1, "pages": pages,
            "text_sha256": hashlib.sha256(inventory.compact(pages).encode("utf-8")).hexdigest(),
        })
    snapshot = {"read_only": "on", "snapshot_at": "2026-11-27T01:00:00Z", "versions": len(documents), "documents": documents}
    raw_snapshot = json.dumps(snapshot).encode("utf-8")
    tiers = {"version": "gazette_tiers_v1", "snapshot_sha256": hashlib.sha256(raw_snapshot).hexdigest(),
             "tiers": [{"native_id": d["native_id"], "title_sha256": hashlib.sha256(d["title"].encode()).hexdigest(),
                        "tier": tier, "rule": "fixture"} for d, (_t, tier) in zip(documents, tiers_by_title)]}
    tiers_path = output.parent / "tiers.json"
    tiers_path.write_text(json.dumps(tiers))
    return snapshot, raw_snapshot, tiers_path, hashlib.sha256(tiers_path.read_bytes()).hexdigest()


class OfficialInventoryTest(unittest.TestCase):
    def test_gazette_admits_only_political_and_policy_tiers_once_per_original(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            snapshot, raw, tiers_path, tiers_sha = gazette_fixture(output, [
                ("Electoral Act: Notice", "political"), ("Dup Policy: Draft strategy", "policy"),
                ("Dup Policy: Draft strategy copy", "policy"), ("Customs and Excise Act: Schedule", "routine"),
                ("Superior Courts Act: Court order", "unclassified"),
            ])
            inventory.prepare(snapshot, register, output, source="govza-notices", snapshot_bytes=raw,
                              tiers_path=tiers_path, tiers_sha=tiers_sha)
            audit = json.loads((output / "snapshot-audit.json").read_text())
            self.assertEqual([p["title"] for p in audit["prepared"]], [
                "Electoral Act: Notice (Government Gazette G 55700, 2026-11-20)",
                "Dup Policy: Draft strategy (Government Gazette G 55701, 2026-11-20)"])
            self.assertEqual([e["reason"] for e in audit["excluded"]],
                             ["duplicate_original", "gazette_routine", "gazette_unclassified"])
            with (output / "register.csv").open() as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual({(r["document_class"], r["publisher"], r["source_url"][:39]) for r in rows},
                             {("gazette_notice", "Government Gazette", "https://www.gov.za/documents/notices/fi")})
            self.assertEqual(rows[0]["source_id"], "GOVZA-NOTICE-FIXTURE-NOTICE-0")

    def test_gazette_admits_optional_tiers_only_on_request(self):
        notices = [("Electoral Act: Notice", "political"), ("Customs and Excise Act: Schedule", "routine"),
                   ("Superior Courts Act: Court order", "unclassified")]
        for admit, prepared, reasons in (
            (("routine",), 2, ["gazette_unclassified"]),
            (("unclassified", "routine"), 3, []),
        ):
            with tempfile.TemporaryDirectory() as temporary:
                output = Path(temporary) / "batch" / "frozen"
                snapshot, raw, tiers_path, tiers_sha = gazette_fixture(output, notices)
                inventory.prepare(snapshot, register, output, source="govza-notices", snapshot_bytes=raw,
                                  tiers_path=tiers_path, tiers_sha=tiers_sha, admit_tiers=admit)
                audit = json.loads((output / "snapshot-audit.json").read_text())
                self.assertEqual(len(audit["prepared"]), prepared)
                self.assertEqual([e["reason"] for e in audit["excluded"]], reasons)
                limits = json.loads((output / "inventory.json").read_text())["coverage_limits"]
                self.assertIn("Admitted tiers: political, policy, " + ", ".join(sorted(admit)), limits)
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            snapshot, raw, tiers_path, tiers_sha = gazette_fixture(output, notices)
            with self.assertRaisesRegex(ValueError, "ADMITTED_TIER_INVALID"):
                inventory.prepare(snapshot, register, output, source="govza-notices", snapshot_bytes=raw,
                                  tiers_path=tiers_path, tiers_sha=tiers_sha, admit_tiers=("estates",))

    def test_gazette_refuses_unbound_or_drifted_tiers_and_titles(self):
        cases = {
            "TIERS_REQUIRED_FOR_GAZETTE_ONLY": lambda s, r, p, h: dict(tiers_path=None, tiers_sha=None),
            "TIERS_HASH_MISMATCH": lambda s, r, p, h: dict(tiers_path=p, tiers_sha="0" * 64),
            "TIERS_SNAPSHOT_MISMATCH": lambda s, r, p, h: dict(tiers_path=p, tiers_sha=h, snapshot_bytes=r + b" "),
        }
        for code, change in cases.items():
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                output = Path(temporary) / "batch" / "frozen"
                snapshot, raw, tiers_path, tiers_sha = gazette_fixture(output, [("Electoral Act: Notice", "political")])
                arguments = dict(source="govza-notices", snapshot_bytes=raw, tiers_path=tiers_path, tiers_sha=tiers_sha)
                arguments.update(change(snapshot, raw, tiers_path, tiers_sha))
                with self.assertRaisesRegex(ValueError, code):
                    inventory.prepare(snapshot, register, output, **arguments)
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            snapshot, raw, tiers_path, tiers_sha = gazette_fixture(output, [("Electoral Act: Notice", "political")])
            snapshot["documents"][0]["knowledge_title"] = "Electoral Act: Notice"
            with self.assertRaisesRegex(ValueError, "KNOWLEDGE_TITLE_MISMATCH"):
                inventory.prepare(snapshot, register, output, source="govza-notices", snapshot_bytes=raw,
                                  tiers_path=tiers_path, tiers_sha=tiers_sha)
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            snapshot, raw, tiers_path, tiers_sha = gazette_fixture(output, [("Electoral Act: Notice", "political")])
            with self.assertRaisesRegex(ValueError, "TIERS_REQUIRED_FOR_GAZETTE_ONLY"):
                inventory.prepare(fixture(Path(temporary) / "m" / "frozen", [{"physical_page": 1, "text": "x y"}]),
                                  register, Path(temporary) / "m" / "frozen", tiers_path=tiers_path, tiers_sha=tiers_sha)

    def test_redacts_native_and_ocr_contact_shapes_without_consuming_adjacent_text(self):
        text = (
            "Proceeding continues. E-mail: fixtures @ example . invalid\n"
            "Call +27 (82) 000 0000 or (012) 000-0000. ID number: 880101 5555 00 0. "
            "An OCR form was 880101XX****0. Telephone: 82 000 0000. Next item."
        )
        clean, counts = inventory.sanitize(text)
        self.assertEqual(counts, {"email": 1, "id_number": 2, "labelled_number": 1, "phone": 2})
        self.assertIn("Proceeding continues.", clean)
        self.assertIn("Next item.", clean)
        self.assertEqual(inventory.privacy_hits(clean), 0)
        with self.assertRaisesRegex(ValueError, "RESIDUAL_PRIVATE_PATTERN"):
            inventory.sanitize("unresolved @ glyph")

    def test_chunks_cover_each_page_and_bind_original_and_stored_text(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            source = fixture(output, [
                {"physical_page": 1, "text": " ".join(f"word{i}" for i in range(420))},
                {"physical_page": 2, "text": " "},
                {"physical_page": 3, "text": "New page 😀. Contact: fixture@example.invalid."},
            ])
            inventory.prepare(source, register, output)
            records = [json.loads(line) for line in next((output / "chunks").glob("*.jsonl")).read_text().splitlines()]
            self.assertEqual([r["page_start"] for r in records], [1, 1, 3])
            self.assertTrue(all(r["page_start"] == r["page_end"] for r in records))
            self.assertEqual([r["word_count"] for r in records[:2]], [400, 20])
            self.assertTrue(all(r["source_sha256"] == source["documents"][0]["raw_sha256"] for r in records))
            self.assertEqual(records[-1]["char_count"], len(records[-1]["text"]))
            self.assertNotIn("@", records[-1]["text"])
            audit = json.loads((output / "snapshot-audit.json").read_text())
            self.assertEqual(audit["prepared"][0]["blank_pages"], 1)
            self.assertEqual(audit["prepared"][0]["parser_version"], inventory.OCR_VERSION)
            with (output / "register.csv").open() as handle:
                row = next(csv.DictReader(handle))
            self.assertEqual((row["document_class"], row["review_approval"], row["retrieval_eligibility"]), ("speech", "pending", "blocked"))

    def test_holds_only_an_explicit_missing_original_and_excludes_gazette(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            source = fixture(output, [{"physical_page": 1, "text": "Hearing resumes on Monday."}])
            base = source["documents"][0]
            missing = "890b5636-0949-4f85-8f1e-9766c6c1a378"
            source["documents"] += [
                {**base, "native_id": missing, "title": "Missing original", "raw_sha256": "b" * 64},
                {**base, "native_id": "7e4cb1e6-4b7a-4b7e-940f-d23b1ac0c448", "title": "Government-Gazette_Proclamation-001"},
            ]
            inventory.prepare(source, register, output, [missing])
            audit = json.loads((output / "snapshot-audit.json").read_text())
            self.assertEqual([r["reason"] for r in audit["excluded"]], ["archived_original_missing", "gazette_proclamation"])
            self.assertEqual(len(audit["prepared"]), 1)

    def test_rejects_existing_title_drift_and_out_of_order_pages(self):
        checks = {
            "TITLE_ALREADY_PRESENT": {"existing_title_rows": 1},
            "STORED_TEXT_HASH_MISMATCH": {"text_sha256": "b" * 64},
            "PHYSICAL_PAGE_ORDER_MISMATCH": {"pages": [{"physical_page": 2, "text": "Wrong page"}]},
            "SOURCE_IDENTITY_OR_METADATA_DRIFT": {"current_metadata_sha256": "b" * 64},
        }
        for code, change in checks.items():
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                output = Path(temporary) / "batch" / "frozen"
                source = fixture(output, [{"physical_page": 1, "text": "Hearing resumes on Monday."}])
                source["documents"][0].update(change)
                with self.assertRaisesRegex(ValueError, code):
                    inventory.prepare(source, register, output)

    def test_omits_only_reviewed_pages_and_declares_them(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            source = fixture(output, [
                {"physical_page": 1, "text": "Hearing resumes on Monday."},
                {"physical_page": 2, "text": "Beton Monate appolscad Mirimmer of Pilze 30 JUNE 2124"},
            ])
            native_id = source["documents"][0]["native_id"]
            inventory.prepare(source, register, output, omit_pages=[f"{native_id}:2"])
            records = [json.loads(line) for line in next((output / "chunks").glob("*.jsonl")).read_text().splitlines()]
            self.assertEqual([r["page_start"] for r in records], [1])
            self.assertNotIn("Pilze", "".join(r["text"] for r in records))
            listing = json.loads((output / "inventory.json").read_text())["new_batches"][0]["sources"][0]
            self.assertEqual(listing["declared_omissions"], [{"physical_page": 2, "reason": "unreadable OCR omitted by review"}])
            self.assertEqual(listing["source"]["pages"], 2)
        for bad in ("not-a-uuid:2", f"{native_id}:3", f"{native_id}:x", "890b5636-0949-4f85-8f1e-9766c6c1a378:1"):
            with self.subTest(bad=bad), tempfile.TemporaryDirectory() as temporary:
                output = Path(temporary) / "batch" / "frozen"
                source = fixture(output, [{"physical_page": 1, "text": "One."}, {"physical_page": 2, "text": "Two."}])
                with self.assertRaisesRegex(ValueError, "OMIT_PAGE_(INVALID|SCOPE)"):
                    inventory.prepare(source, register, output, omit_pages=[bad])
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            source = fixture(output, [{"physical_page": 1, "text": "Only page."}])
            with self.assertRaisesRegex(ValueError, "OMIT_PAGE_SCOPE"):
                inventory.prepare(source, register, output, omit_pages=[f"{native_id}:1"])

    def test_repairs_ti_ligature_only_on_review_and_replaces_only_published_titles(self):
        text = "Corrup9on in the Jus9ce System, R9 million, hash 9e5d9ab and code A9."
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / "batch" / "frozen"
            source = fixture(output, [{"physical_page": 1, "text": text}])
            source["documents"][0]["existing_title_rows"] = 2
            native_id = source["documents"][0]["native_id"]
            inventory.prepare(source, register, output, repair_ligatures=[native_id], replace=[native_id])
            record = json.loads(next((output / "chunks").glob("*.jsonl")).read_text().splitlines()[0])
            self.assertEqual(record["text"], "Corruption in the Justice System, R9 million, hash 9e5d9ab and code A9.")
            audit = json.loads((output / "snapshot-audit.json").read_text())["prepared"][0]
            self.assertEqual((audit["ligature_repairs"], audit["disposition"]), (2, "repair_replace"))
            with (output / "register.csv").open(encoding="utf-8") as stream:
                row = next(csv.DictReader(stream))
            self.assertEqual((row["ingestion_disposition"], row["current_production_state"]), ("repair_replace", "present"))
            self.assertIn("2 'ti' ligatures", row["notes"])
        cases = {
            "LIGATURE_REPAIR_UNUSED": ({"text": "Clean text only."}, 0, {"repair_ligatures": "self"}),
            "REPLACE_TARGET_MISSING": ({"text": text}, 0, {"replace": "self"}),
            "TITLE_ALREADY_PRESENT": ({"text": text}, 1, {}),
            "REVIEWED_TARGET_SCOPE": ({"text": text}, 0, {"repair_ligatures": "890b5636-0949-4f85-8f1e-9766c6c1a378"}),
            "REVIEWED_TARGET_INVALID": ({"text": text}, 0, {"replace": "not-a-uuid"}),
        }
        for code, (page, rows, options) in cases.items():
            with self.subTest(code=code), tempfile.TemporaryDirectory() as temporary:
                output = Path(temporary) / "batch" / "frozen"
                source = fixture(output, [{"physical_page": 1, **page}])
                source["documents"][0]["existing_title_rows"] = rows
                own = source["documents"][0]["native_id"]
                kwargs = {k: [own if v == "self" else v] for k, v in options.items()}
                with self.assertRaisesRegex(ValueError, code):
                    inventory.prepare(source, register, output, **kwargs)
        unrepaired, _ = inventory.repair_ti_ligature("Poli9cal ff9bed 2024")
        self.assertEqual(unrepaired, "Political ff9bed 2024")

    def test_control_separators_become_plain_spaces(self):
        clean, _ = inventory.sanitize("Schedule\x1fNo. 1\x85applies\x1cnow")
        self.assertEqual(clean, "Schedule No. 1 applies now")

    def test_char_ceiling(self):
        words = ["a" * 2000, "b" * 2000, "c"]
        text = " ".join(words)
        chunks = [text[start:end] for start, end, _ in inventory.page_chunks(text)]
        self.assertEqual(chunks, [words[0], " ".join(words[1:])])


if __name__ == "__main__":
    unittest.main()
