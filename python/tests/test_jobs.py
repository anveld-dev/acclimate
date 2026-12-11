import asyncio
import base64
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from _fake_service import path_only, payload_sha256, serve_fake_http
from acclimate import (
    Acclimate,
    AcclimateClient,
    ApiError,
    AsyncAcclimateClient,
    AsyncAcclimate,
    DeliveryError,
    DeliveryReporter,
    HttpRequest,
    HttpResponse,
    Job,
    TransportError,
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


class ReporterScopeTest(unittest.TestCase):
    """A reporter for another workspace or connection is a caller bug, refused before any request."""

    CONN = "a7100000-0000-4000-8000-000000000001"
    OTHER = "a7100000-0000-4000-8000-000000000002"

    def setUp(self):
        self.service = DeliveryService()
        self.requests: list[tuple[str, str]] = []

        def respond(method, raw_path, headers, body):
            self.requests.append((method, path_only(raw_path)))
            return self.service.respond(method, raw_path, headers, body)

        server_ctx = serve_fake_http(respond)
        self.url = server_ctx.__enter__().url
        self.addCleanup(server_ctx.__exit__, None, None, None)
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.writer = AcclimateClient(self.url, "token", "writer")

    def reporter(self, workspace: str, connection: str) -> DeliveryReporter:
        reporter = DeliveryReporter(self.writer, workspace, connection)
        self.addCleanup(reporter.close)
        return reporter

    def assert_refused(self, call):
        with self.assertRaises(UsageError) as caught:
            call()
        self.assertEqual(caught.exception.field, "reporter")
        self.assertIn("reporter", str(caught.exception))

    def every_entry(self, reporter: DeliveryReporter, connection_id: str | None):
        cache = str(self.tmp / "cache")
        client = AcclimateClient(self.url, "token", "reader", connection_id=connection_id)
        async_client = AsyncAcclimateClient(self.url, "token", "reader", connection_id=connection_id)
        sdk = Acclimate(self.url, "w", "token", cache_dir=cache, connection_id=connection_id)
        async_sdk = AsyncAcclimate(self.url, "w", "token", cache_dir=cache, connection_id=connection_id)
        bundle, version_id = self.service.bundle, self.service.version["id"]
        return [
            lambda: client.prepare("w", bundle, channel="stable", cache_dir=cache, reporter=reporter),
            lambda: client.prepare(
                "w", bundle, channel="stable", cache_dir=cache, reporter=reporter, materialize=False
            ),
            lambda: resolve_and_cache(client, "w", bundle, cache_dir=cache, channel="stable", reporter=reporter),
            lambda: resolve_and_cache(
                client, "w", bundle, cache_dir=cache, version_id=version_id, reporter=reporter
            ),
            lambda: sdk.job("support", reporter=reporter),
            lambda: sdk.job("support", version_id=version_id, reporter=reporter),
            lambda: asyncio.run(async_sdk.job("support", reporter=reporter)),
            lambda: asyncio.run(
                async_client.prepare("w", bundle, channel="stable", cache_dir=cache, reporter=reporter)
            ),
        ]

    def test_reporter_for_another_connection_or_workspace_is_refused_before_any_request(self):
        sibling = self.reporter("w", self.OTHER)
        other_workspace = self.reporter("q", self.CONN)
        for reporter in (sibling, other_workspace):
            for call in self.every_entry(reporter, self.CONN):
                self.assert_refused(call)
        # The workspace is checked even when the client reads for no connection.
        for call in self.every_entry(other_workspace, None):
            self.assert_refused(call)
        self.assertTrue(sibling.wait(1))
        self.assertTrue(other_workspace.wait(1))
        self.assertEqual(self.requests, [])
        self.assertEqual(self.service.receipts, [])

    def test_matching_reporter_still_reports(self):
        cache = str(self.tmp / "cache")
        # Connection IDs compare without case.
        matching = self.reporter("w", self.CONN.upper())
        client = AcclimateClient(self.url, "token", "reader", connection_id=self.CONN)
        with client.prepare("w", self.service.bundle, channel="stable", cache_dir=cache, reporter=matching) as job:
            self.assertEqual(job.report_started()["stage"], "started")
        # As in TypeScript, a client without a connection checks the workspace only.
        any_connection = self.reporter("w", self.OTHER)
        unscoped = AcclimateClient(self.url, "token", "reader")
        with unscoped.prepare(
            "w", self.service.bundle, channel="stable", cache_dir=cache, reporter=any_connection
        ) as job:
            self.assertEqual(job.report_started()["stage"], "started")
        self.assertTrue(matching.wait(2))
        self.assertTrue(any_connection.wait(2))
        self.assertEqual(
            [(r["connectionId"], r["stage"]) for r in self.service.receipts if r["stage"] == "started"],
            [(self.CONN.upper(), "started"), (self.OTHER, "started")],
        )


class OfflineService:
    """One bundle named ``support`` behind a transport that can fail the way an outage does."""

    def __init__(self):
        self.payload = b'{"schemaVersion":1,"files":[{"path":"AGENTS.md","kind":"instruction","text":"Run offline."}]}\n'
        self.bundle_id = "bundle"
        self.version = {
            "id": "version",
            "bundleId": "bundle",
            "parentVersionId": None,
            "digest": payload_sha256(self.payload),
            "createdAt": "2026-12-11T00:00:00Z",
        }
        self.outage: str | int | None = None
        self.paths: list[str] = []

    def transport(self, request: HttpRequest) -> HttpResponse:
        path = path_only(request.url)
        self.paths.append(path)
        if self.outage == "unreachable":
            raise ConnectionRefusedError("connection refused")
        if self.outage is not None:
            error = {"error": {"code": "x", "message": "x", "requestId": "r"}}
            return HttpResponse(int(self.outage), {}, json.dumps(error).encode())
        if path.endswith("/bundles"):
            body: object = {"items": [{"id": self.bundle_id, "name": "support"}], "nextCursor": None}
        elif path.endswith("/channels/stable"):
            body = {"channel": "stable", "revision": "1", "version": self.version}
        elif path.endswith("/versions/version"):
            body = self.version
        elif path.endswith("/payload"):
            return HttpResponse(200, {}, self.payload)
        else:
            return HttpResponse(404, {}, b'{"error":{"code":"not_found","message":"x"}}')
        return HttpResponse(200, {}, json.dumps(body).encode())


class OfflineJobTest(unittest.TestCase):
    """The cases of the TypeScript SDK's pinned offline job test, in the same order."""

    def setUp(self):
        self.service = OfflineService()
        self.cache = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve() / "cache"
        self.pinned = {
            "version_id": self.service.version["id"],
            "offline": {"pinned_version_id": self.service.version["id"]},
        }

    def connect(self, workspace="test", cls=Acclimate, **options):
        return cls(
            "http://service.example",
            workspace,
            "token",
            cache_dir=self.cache,
            transport=self.service.transport,
            **options,
        )

    def assert_cache_miss(self, acclimate, bundle="support"):
        with self.assertRaises(DeliveryError) as raised:
            acclimate.job(bundle, **self.pinned)
        self.assertEqual(raised.exception.code, "cache_miss")
        # The outage that led to the cache stays attached for the caller's logs.
        self.assertIsInstance(raised.exception.__cause__, TransportError)

    def test_pinned_offline_job_finds_its_bundle_and_version_in_the_cache(self):
        service, pinned = self.service, self.pinned
        acclimate = self.connect()
        # Nothing is cached yet, so an outage on the first job has nothing to fall back to.
        service.outage = "unreachable"
        self.assert_cache_miss(acclimate)
        service.outage = None
        self.assertFalse(acclimate.job("support", channel="stable").version["stale"])

        for outage in ("unreachable", 502, 503, 504):
            with self.subTest(outage=outage):
                service.outage = outage
                job = acclimate.job("support", **pinned)
                self.assertEqual(job.version["version"], service.version)
                self.assertTrue(job.version["stale"])
                self.assertEqual(job.instructions, "Run offline.")
        service.outage = "unreachable"
        # A process that starts during the outage reads the same cache.
        self.assertTrue(self.connect().job("support", **pinned).version["stale"])

        # The fallback stays as narrow as the version's own: an outage, and the pinned version only.
        with self.assertRaises(TransportError):
            acclimate.job("support", version_id=service.version["id"])
        with self.assertRaises(TransportError):
            acclimate.job("support", channel="stable")
        with self.assertRaises(TransportError):
            acclimate.job("support")
        with self.assertRaises(TransportError):
            acclimate.job("support", channel="stable", offline=pinned["offline"])
        with self.assertRaises(TransportError):
            acclimate.job("support", version_id="another", offline=pinned["offline"])
        self.assert_cache_miss(acclimate, "never-resolved")
        self.assert_cache_miss(self.connect("another-workspace"))
        for status in (403, 404, 500):
            with self.subTest(status=status):
                service.outage = status
                with self.assertRaises(ApiError) as denied:
                    acclimate.job("support", **pinned)
                self.assertEqual(denied.exception.status, status)

        # While the service answers, the name is looked up again on every job.
        service.outage = None
        service.paths.clear()
        self.assertFalse(acclimate.job("support", **pinned).version["stale"])
        self.assertTrue(any(path.endswith("/bundles") for path in service.paths))

        # A cached payload that no longer matches the version's digest is never served offline.
        forged = base64.b64encode(service.payload.replace(b"Run offline.", b"Run forged.")).decode()
        for entry in self.cache.iterdir():
            if "payloadBytes" in json.loads(entry.read_text()):
                entry.write_text(json.dumps({"payloadBytes": forged}))
        service.outage = "unreachable"
        with self.assertRaises(DeliveryError) as mismatch:
            acclimate.job("support", **pinned)
        self.assertEqual(mismatch.exception.code, "digest_mismatch")

    def test_the_recorded_name_follows_the_service_and_the_connection(self):
        service, pinned = self.service, self.pinned
        connection = "a7100000-0000-4000-8000-000000000001"
        self.connect().job("support", **pinned)
        # A record made without a connection is not read for one, as with the version entries.
        scoped = self.connect(connection_id=connection)
        service.outage = "unreachable"
        self.assert_cache_miss(scoped)
        service.outage = None
        scoped.job("support", **pinned)
        service.outage = 503
        self.assertTrue(scoped.job("support", **pinned).version["stale"])

        # The name now belongs to another bundle: the next online job replaces the record, so an
        # outage after it does not run the old bundle's version under the new bundle's name.
        service.outage = None
        service.bundle_id = "renamed"
        # A job that fails after the lookup leaves the record of the last job that ran.
        with self.assertRaises(DeliveryError) as wrong_bundle:
            self.connect().job("support", **pinned)
        self.assertEqual(wrong_bundle.exception.code, "invalid_response")
        service.outage = "unreachable"
        self.assertEqual(self.connect().job("support", **pinned).version["version"]["bundleId"], "bundle")
        service.outage = None
        service.version = {**service.version, "bundleId": "renamed"}
        self.assertFalse(self.connect().job("support", **pinned).version["stale"])
        service.outage = "unreachable"
        job = self.connect().job("support", **pinned)
        self.assertEqual(job.version["version"]["bundleId"], "renamed")

    def test_a_small_cache_keeps_the_record_its_offline_job_needs(self):
        service, pinned = self.service, self.pinned
        acclimate = self.connect()
        acclimate.job("support", max_cache_bytes=1, **pinned)
        service.outage = "unreachable"
        for _ in range(2):
            self.assertTrue(acclimate.job("support", max_cache_bytes=1, **pinned).version["stale"])

    def test_an_unusable_record_is_a_cache_miss_and_an_unsafe_one_is_refused(self):
        service, pinned = self.service, self.pinned
        acclimate = self.connect()
        acclimate.job("support", **pinned)
        [record] = [
            entry for entry in self.cache.iterdir() if "bundleId" in json.loads(entry.read_text())
        ]
        self.assertEqual(
            {key: value for key, value in json.loads(record.read_text()).items() if key != "cachedAt"},
            {"name": "support", "bundleId": "bundle"},
        )
        self.assertEqual(record.stat().st_mode & 0o777, 0o600)
        service.outage = "unreachable"
        for text in ("{", "[]", '{"name":"other","bundleId":"bundle"}', '{"name":"support","bundleId":7}'):
            with self.subTest(text=text):
                record.write_text(text)
                self.assert_cache_miss(acclimate)
        record.unlink(missing_ok=True)
        target = self.cache.parent / "planted"
        target.write_text('{"name":"support","bundleId":"bundle"}')
        record.symlink_to(target)
        with self.assertRaises(DeliveryError) as unsafe:
            acclimate.job("support", **pinned)
        self.assertEqual(unsafe.exception.code, "unsafe_cache")

    def test_async_job_falls_back_the_same_way(self):
        service, pinned = self.service, self.pinned

        async def run():
            acclimate = self.connect(cls=AsyncAcclimate)
            self.assertFalse((await acclimate.job("support", **pinned)).version["stale"])
            service.outage = "unreachable"
            job = await acclimate.job("support", **pinned)
            self.assertTrue(job.version["stale"])
            self.assertEqual(job.instructions, "Run offline.")
            with self.assertRaises(TransportError):
                await acclimate.job("support", version_id=service.version["id"])

        asyncio.run(run())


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
