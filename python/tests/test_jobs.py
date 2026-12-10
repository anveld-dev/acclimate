import hashlib
import http.server
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4
from acclimate import Acclimate, UsageError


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
            "digest": "sha256:" + hashlib.sha256(self.payload).hexdigest(),
            "createdAt": "2026-11-20T00:00:00Z",
        }

    def respond(self, path, method, body, key, authorization):
        if path.endswith("/bundles"):
            return {
                "items": [{"id": self.bundle, "name": "support"}],
                "nextCursor": None,
            }
        if path.endswith("/channels/stable"):
            return {"channel": "stable", "revision": "1", "version": self.version}
        if path.endswith("/payload"):
            return self.payload
        if path.endswith(self.version["id"]):
            return self.version
        return {"error": {"code": "not_found"}}, 404


class JobDeliveryTest(unittest.TestCase):
    def setUp(self):
        self.service = service = DeliveryService()

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def handle_request(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length", 0)))
                result = service.respond(
                    urlsplit(self.path).path,
                    self.command,
                    json.loads(raw) if raw else None,
                    self.headers.get("Idempotency-Key"),
                    self.headers.get("Authorization"),
                )
                result, status = result if isinstance(result, tuple) else (result, 200)
                data = (
                    result if isinstance(result, bytes) else json.dumps(result).encode()
                )
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = handle_request

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}"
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
