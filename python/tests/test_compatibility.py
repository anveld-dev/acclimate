"""Tests for compatibility checks and public payload verification utilities."""

import hashlib
import json
from pathlib import Path
import unittest

import acclimate
from acclimate import (
    AcclimateError,
    CompatibilityIssue,
    DeliveryError,
    assert_compatible,
    compatibility_issues,
    file_kind_for_path,
    payload_digest,
    verify_payload_bytes,
)
from acclimate._jobs import payload_digest as jobs_payload_digest

FIXTURES = json.loads(
    (Path(__file__).resolve().parents[2] / "contracts" / "fixtures" / "native-compatibility.json").read_text(
        encoding="utf-8"
    )
)


class CompatibilityAndPayloadUtilsTest(unittest.TestCase):
    def test_native_compatibility_fixtures_match_typescript(self) -> None:
        for fixture in FIXTURES:
            with self.subTest(name=fixture["name"], target=fixture["target"]):
                payload = {"schemaVersion": 1, "files": fixture["files"]}
                issues = compatibility_issues(payload, fixture["target"])
                self.assertEqual([issue.code for issue in issues], fixture["codes"])
                if fixture["codes"]:
                    with self.assertRaises(DeliveryError) as err:
                        assert_compatible(payload, fixture["target"])
                    self.assertEqual(err.exception.code, "invalid_payload")
                    self.assertEqual(err.exception.issues, issues)
                else:
                    assert_compatible(payload, fixture["target"])

    def test_assert_compatible_omits_sensitive_body_and_tracks_issues(self) -> None:
        payload = {
            "schemaVersion": 1,
            "files": [
                {
                    "path": "skills/check/SKILL.md",
                    "kind": "skill",
                    "text": "---\nname: wrong\ndescription: Secret details\n---\nBody",
                }
            ],
        }
        with self.assertRaises(DeliveryError) as caught:
            assert_compatible(payload, "codex")
        self.assertIsInstance(caught.exception, AcclimateError)
        self.assertEqual(caught.exception.code, "invalid_payload")
        self.assertIsNotNone(caught.exception.issues)
        self.assertEqual(len(caught.exception.issues), 1)
        self.assertIsInstance(caught.exception.issues[0], CompatibilityIssue)
        self.assertTrue(str(caught.exception).startswith("skills/check/SKILL.md: [skill_metadata] "))
        self.assertNotIn("Secret", str(caught.exception))
        self.assertNotIn("Body", str(caught.exception))

        unknown = compatibility_issues({"schemaVersion": 1, "files": []}, "unknown")  # type: ignore[arg-type]
        self.assertEqual([issue.code for issue in unknown], ["unknown_target"])

    def test_file_kind_for_path_verify_payload_bytes_and_payload_digest(self) -> None:
        self.assertEqual(file_kind_for_path("AGENTS.md"), "instruction")
        self.assertEqual(file_kind_for_path("docs/guide.md"), "instruction")
        self.assertEqual(file_kind_for_path("skills/triage/SKILL.md"), "skill")
        self.assertEqual(file_kind_for_path("memory/prefs.md"), "memory")

        payload = {"schemaVersion": 1, "files": [{"path": "AGENTS.md", "kind": "instruction", "text": "Be concise."}]}
        raw = (json.dumps(payload, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        digest = "sha256:" + hashlib.sha256(raw).hexdigest()
        self.assertEqual(payload_digest(payload), digest)
        self.assertIs(acclimate.payload_digest, jobs_payload_digest)
        self.assertEqual(verify_payload_bytes(raw, digest), payload)

        # Digest check MUST run before UTF-8/JSON decoding!
        invalid_utf8 = b"\xff\xfe\xfd"
        with self.assertRaises(DeliveryError) as mismatch_err:
            verify_payload_bytes(invalid_utf8, digest)
        self.assertEqual(mismatch_err.exception.code, "digest_mismatch")

        # Matching digest with invalid UTF-8/JSON raises invalid_payload.
        bad_utf8_digest = "sha256:" + hashlib.sha256(invalid_utf8).hexdigest()
        with self.assertRaises(DeliveryError) as utf8_err:
            verify_payload_bytes(invalid_utf8, bad_utf8_digest)
        self.assertEqual(utf8_err.exception.code, "invalid_payload")


if __name__ == "__main__":
    unittest.main()
