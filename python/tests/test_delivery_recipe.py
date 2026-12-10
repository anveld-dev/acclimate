import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

try:
    from _fake_service import path_only, payload_sha256, serve_fake_http
except ImportError:
    from tests._fake_service import path_only, payload_sha256, serve_fake_http


class RecipeTests(unittest.TestCase):
    def _run_reporting_case(
        self,
        reporting: str,
        payload: bytes,
        version: dict[str, object],
        root: Path,
    ) -> None:
        events: list[dict[str, object]] = []
        identities: list[str | None] = []
        release = threading.Event()

        def handle(method: str, raw_path: str, headers: dict[str, str], body: bytes):
            identities.append(headers.get("authorization"))
            if method == "GET":
                if path_only(raw_path).endswith("/payload"):
                    return 200, payload
                return 200, {"channel": "stable", "revision": "1", "version": version}
            if reporting == "stalled":
                release.wait(2.0)
                return None
            if reporting == "healthy":
                events.append(json.loads(body))
            return (403 if reporting == "denied" else 200), b"{}"

        with serve_fake_http(handle) as server:
            try:
                with tempfile.TemporaryDirectory(prefix="acclimate-python-recipe-") as directory:
                    env = dict(
                        os.environ,
                        PYTHONPATH=str(root / "python"),
                        ACCLIMATE_URL=server.url,
                        ACCLIMATE_TOKEN="read-only",
                        ACCLIMATE_WORKSPACE="p",
                        ACCLIMATE_BUNDLE="b",
                        ACCLIMATE_CHANNEL="stable",
                        ACCLIMATE_SCOPE="test-app",
                        ACCLIMATE_CACHE=directory + "/cache",
                        ACCLIMATE_JOB_DIR=directory + "/job",
                        ACCLIMATE_RECEIPT_TOKEN="",
                        ACCLIMATE_CONNECTION="a7100000-0000-4000-8000-000000000001",
                    )
                    if reporting != "disabled":
                        env.update(ACCLIMATE_RECEIPT_TOKEN="receipt-only")
                    result = subprocess.run(
                        [sys.executable, str(root / "python/examples/delivery_check.py")],
                        env=env,
                        capture_output=True,
                        text=True,
                        timeout=5,
                    )
                    self.assertEqual(result.returncode, 0, result.stderr)
                    output = json.loads(result.stdout)
                    self.assertEqual(output["checkedFiles"], 1)
                    self.assertNotIn("started", output)
                    self.assertEqual(output["digest"], version["digest"])
                    self.assertEqual(list(Path(directory + "/job").iterdir()), [])
                    if reporting == "healthy":
                        self.assertEqual(
                            [e["stage"] for e in events],
                            ["resolved", "downloaded", "verified", "prepared"],
                        )
                        self.assertTrue(
                            all(e["versionId"] == "v" and "content" not in e for e in events)
                        )
                    else:
                        self.assertEqual(events, [])
                    self.assertEqual(identities[:2], ["Bearer read-only"] * 2)
                    self.assertTrue(all(i == "Bearer receipt-only" for i in identities[2:]))
            finally:
                release.set()

    def test_delivery_check_and_optional_receipt_failure(self):
        payload = json.dumps(
            {
                "schemaVersion": 1,
                "files": [{"path": "AGENTS.md", "kind": "instruction", "text": "Pinned guidance"}],
            }
        ).encode()
        version: dict[str, object] = {
            "id": "v",
            "bundleId": "b",
            "parentVersionId": None,
            "digest": payload_sha256(payload),
            "createdAt": "2026-11-14",
        }
        root = Path(__file__).resolve().parents[2]
        for reporting in ("disabled", "healthy", "denied", "stalled"):
            with self.subTest(reporting=reporting):
                self._run_reporting_case(reporting, payload, version, root)
