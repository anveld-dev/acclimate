import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

try:
    from _fake_service import path_only, payload_sha256, serve_fake_http
except ImportError:
    from tests._fake_service import path_only, payload_sha256, serve_fake_http
from acclimate import (
    Acclimate,
    DeliveryReporter,
    HttpRequest,
    HttpResponse,
    Job,
    UsageError,
    resolve_and_cache,
)


class DeliveryService:
    def __init__(self):
        self.bundle = str(uuid4())
        self.payload = (
            Path(__file__).resolve().parents[2] / "contracts/fixtures/bundle-v1.json"
        ).read_bytes()
        self.version = {
            "id": str(uuid4()),
            "bundleId": self.bundle,
            "parentVersionId": None,
            "digest": payload_sha256(self.payload),
            "createdAt": "2026-11-20T00:00:00Z",
        }
        self.receipts: list[dict] = []

    def respond(self, method: str, raw_path: str, headers: dict[str, str], body: bytes):
        path = path_only(raw_path)
        if path.endswith("/receipts") and method == "POST":
            import json
            self.receipts.append(json.loads(body))
            return 200, {}
        if path.endswith("/bundles"):
            return 200, {
                "items": [{"id": self.bundle, "name": "support"}],
                "nextCursor": None,
            }
        if path.endswith("/channels/stable"):
            return 200, {"channel": "stable", "revision": "1", "version": self.version}
        if path.endswith("/payload"):
            return 200, self.payload
        if path.endswith(self.version["id"]):
            return 200, self.version
        return 404, {"error": {"code": "not_found"}}


class JobDeliveryTest(unittest.TestCase):
    def setUp(self):
        self.service = DeliveryService()
        server_ctx = serve_fake_http(self.service.respond)
        server = server_ctx.__enter__()
        self.addCleanup(server_ctx.__exit__, None, None, None)
        self.url = server.url
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def test_job_pins_version_and_stages_isolated_copy(self):
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "ACCLIMATE_URL": self.url,
                    "ACCLIMATE_WORKSPACE": "w",
                    "ACCLIMATE_TOKEN": "token",
                },
            )
        )
        job = Acclimate.from_env(cache_dir=self.tmp / "delivery").job(
            "support", channel="stable"
        )
        original_version = self.service.version["id"]
        self.service.version["id"] = str(uuid4())
        with job.prepare() as prepared:
            self.assertEqual(prepared.version["version"]["id"], original_version)
            self.assertEqual(
                prepared.version["version"]["digest"],
                job.version["version"]["digest"],
            )

    def test_acclimate_options_selection_and_receipt_retention(self):
        conn = "a7100000-0000-4000-8000-000000000001"
        sdk = Acclimate(
            self.url,
            "w",
            "token",
            cache_dir=self.tmp / "cache",
            scope="custom-scope",
            connection_id=conn,
        )
        self.assertEqual(sdk.client.scope, "custom-scope")
        self.assertEqual(sdk.client.connection_id, conn)

        with self.assertRaises(UsageError) as err:
            sdk.job("support", channel="stable", version_id=self.service.version["id"])
        self.assertEqual(err.exception.field, "selection")

        reporter = DeliveryReporter(sdk.client, "w", conn)
        try:
            # Defaults to channel="stable" when both channel and version_id are omitted.
            job = sdk.job("support", reporter=reporter)
            with job.prepare() as prepared:
                receipt = prepared.report_started()
                self.assertIsNotNone(receipt)
                self.assertEqual(receipt["stage"], "started")
                # Job.report_started() shares the bound start receipt without duplicating it.
                self.assertEqual(job.report_started(), receipt)
            job.cleanup()
            self.assertTrue(reporter.wait(2))
            self.assertEqual(
                [e["stage"] for e in self.service.receipts],
                ["resolved", "downloaded", "verified", "prepared", "started"],
            )

            # Offline pinned version via Acclimate.job(version_id=..., offline=...)
            pinned_id = self.service.version["id"]
            self.service.receipts.clear()
            direct_version = resolve_and_cache(
                sdk.client,
                "w",
                self.service.bundle,
                cache_dir=str(self.tmp / "cache"),
                version_id=pinned_id,
                reporter=reporter,
            )
            direct_job = Job(direct_version)
            with direct_job.prepare() as prepared_direct:
                self.assertIsNotNone(prepared_direct.report_started())
            self.assertTrue(reporter.wait(2))
            self.assertIn("prepared", [e["stage"] for e in self.service.receipts])
            self.assertIn("started", [e["stage"] for e in self.service.receipts])
        finally:
            reporter.close()

        # Custom transport is forwarded by Acclimate.
        seen: list[HttpRequest] = []

        def transport(req: HttpRequest) -> HttpResponse:
            seen.append(req)
            return HttpResponse(200, {}, b"ok")

        custom_sdk = Acclimate("https://service.example", "w", "token", transport=transport)
        self.assertEqual(custom_sdk.client.health(), "ok")
        self.assertEqual(len(seen), 1)


class PagedBundles:
    """Serves bundle listing pages in order and records the cursors requested."""

    def __init__(self, *pages):
        self.pages = pages
        self.cursors = []

    def list_bundles(self, workspace_id, *, cursor=None, limit=50):
        self.cursors.append(cursor)
        index = 0 if cursor is None else int(cursor)
        last = index + 1 == len(self.pages)
        return {
            "items": [{"id": id, "name": name} for id, name in self.pages[index]],
            "nextCursor": None if last else str(index + 1),
        }


class BundleLookupTest(unittest.TestCase):
    def acclimate(self, bundles):
        sdk = Acclimate("http://127.0.0.1:9", "w", "token")
        sdk.client = bundles
        return sdk

    def test_a_unique_name_resolves_across_pages(self):
        bundles = PagedBundles([("a", "other")], [("b", "support")])
        self.assertEqual(self.acclimate(bundles)._bundle_id("support"), "b")

    def test_a_shared_name_raises_instead_of_picking_one(self):
        bundles = PagedBundles([("a", "support")], [("b", "support")], [("c", "never read")])
        with self.assertRaises(UsageError) as raised:
            self.acclimate(bundles)._bundle_id("support")
        self.assertEqual(raised.exception.field, "bundle")
        self.assertIn("More than one bundle", str(raised.exception))
        self.assertEqual(bundles.cursors, [None, "1"])

    def test_a_missing_name_raises(self):
        with self.assertRaises(UsageError) as raised:
            self.acclimate(PagedBundles([("a", "other")]))._bundle_id("support")
        self.assertEqual(raised.exception.field, "bundle")


if __name__ == "__main__":
    unittest.main()
