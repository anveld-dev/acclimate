import asyncio
import inspect
import os
import tempfile
import threading
import unittest

try:
    from _fake_service import canonical_payload_bytes, path_only, payload_sha256, serve_fake_http
except ImportError:
    from tests._fake_service import canonical_payload_bytes, path_only, payload_sha256, serve_fake_http
from acclimate import (
    AcclimateClient,
    AsyncAcclimate,
    AsyncAcclimateClient,
    AsyncDelivery,
    AsyncPreparedDelivery,
    DeliveryReporter,
    HttpRequest,
    HttpResponse,
    UsageError,
    telemetry_attributes,
)


class AsyncClientTest(unittest.TestCase):
    def setUp(self) -> None:
        self.payload = {
            "schemaVersion": 1,
            "files": [
                {"path": "instructions.md", "kind": "instruction", "text": "Async agent policy."},
            ],
        }
        self.raw_payload = canonical_payload_bytes(self.payload)
        self.digest = payload_sha256(self.raw_payload)
        self.version = {
            "id": "ver-async-1",
            "bundleId": "bun-async",
            "parentVersionId": None,
            "digest": self.digest,
            "createdAt": "2026-11-27T00:00:00Z",
        }
        self.recorded: list[tuple[str, str, str | None, bytes]] = []

        def handle(method: str, raw_path: str, headers: dict[str, str], body: bytes):
            path = path_only(raw_path)
            self.recorded.append((method, raw_path, headers.get("idempotency-key"), body))
            if path.endswith("/bundles"):
                return 200, {
                    "items": [
                        {
                            "id": "bun-async",
                            "workspaceId": "ws-1",
                            "name": "Support",
                            "compatibilityTarget": "generic",
                            "createdAt": "2026-11-27T00:00:00Z",
                            "origin": "created",
                            "sourceLabel": None,
                        }
                    ],
                    "nextCursor": None,
                }
            if path.endswith("/channels/stable"):
                return 200, {"channel": "stable", "revision": "2", "version": self.version}
            if path.endswith("/versions/ver-async-1/payload"):
                return 200, self.raw_payload
            if path.endswith("/versions/ver-async-1"):
                return 200, self.version
            if path.endswith("/versions"):
                return 201, self.version
            if path.endswith("/releases"):
                return 201, {
                    "id": "rel-1",
                    "channel": "stable",
                    "revision": "3",
                    "version": self.version,
                    "previousVersionId": None,
                    "unevaluatedReason": "reason",
                    "reviewer": "machine",
                    "createdAt": "2026-11-27T00:00:00Z",
                }
            if path.endswith("/learning/start"):
                return 200, {"status": "running", "bundleId": "bun-async"}
            if path.endswith("/tasks/recheck"):
                return 200, {"taskIds": []}
            if path.endswith("/close"):
                return 200, {"status": "closed", "operationId": "op-1"}
            return 200, {}

        self.server_ctx = serve_fake_http(handle)
        self.server = self.server_ctx.__enter__()
        self.addCleanup(self.server_ctx.__exit__, None, None, None)

    def test_async_client_exposes_all_sync_client_methods(self) -> None:
        sync_methods = {
            name: list(inspect.signature(value).parameters)
            for name, value in vars(AcclimateClient).items()
            if callable(value) and not name.startswith("_")
        }
        async_methods = {
            name: list(inspect.signature(value).parameters)
            for name, value in vars(AsyncAcclimateClient).items()
            if callable(value) and not name.startswith("_")
        }
        self.assertEqual(set(async_methods), set(sync_methods))
        for name, params in sync_methods.items():
            with self.subTest(method=name):
                self.assertEqual(async_methods[name], params)
                self.assertTrue(inspect.iscoroutinefunction(getattr(AsyncAcclimateClient, name)))

    def test_async_client_prepare_and_cleanup(self) -> None:
        async def run() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                cache_dir = os.path.join(os.path.realpath(tmp), "cache")
                client = AsyncAcclimateClient(self.server.url, "tok", "scope-async")
                bundles = await client.list_bundles("ws-1")
                self.assertEqual(bundles["items"][0]["id"], "bun-async")
                resolution, _etag, not_modified = await client.resolve_channel(
                    "ws-1", "bun-async", "stable"
                )
                self.assertIsNotNone(resolution)
                self.assertFalse(not_modified)
                raw = await client.get_payload("ws-1", "bun-async", "ver-async-1")
                self.assertEqual(raw, self.raw_payload)
                async with await client.prepare(
                    "ws-1", "bun-async", channel="stable", cache_dir=cache_dir
                ) as prepared:
                    self.assertIsInstance(prepared, AsyncPreparedDelivery)
                    self.assertIn("Async agent policy.", prepared.system_prompt)
                    attrs = telemetry_attributes(prepared)
                    self.assertEqual(attrs["acclimate.version_id"], "ver-async-1")
                    self.assertEqual(attrs["acclimate.channel"], "stable")
                    staged_dir = prepared.directory
                    self.assertTrue(os.path.isdir(staged_dir))
                self.assertFalse(os.path.exists(staged_dir))

                async with await client.prepare(
                    "ws-1", "bun-async", channel="stable", cache_dir=cache_dir, materialize=False
                ) as light:
                    self.assertIsInstance(light, AsyncDelivery)
                    self.assertNotIsInstance(light, AsyncPreparedDelivery)
                    self.assertFalse(hasattr(light, "directory"))
                    self.assertEqual(telemetry_attributes(light)["acclimate.version_id"], "ver-async-1")

                with self.assertRaises(UsageError) as err:
                    await client.prepare(
                        "ws-1",
                        "bun-async",
                        channel="stable",
                        cache_dir=cache_dir,
                        destination=tmp,
                        materialize=False,
                    )
                self.assertEqual(err.exception.field, "destination")

        asyncio.run(run())

    def test_async_client_parity_methods_and_transport(self) -> None:
        async def run() -> None:
            client = AsyncAcclimateClient(self.server.url, "tok", "scope-async")
            ver = await client.create_version(
                "ws-1", "bun-async", {"parentVersionId": None, "payload": self.payload}, "k-ver"
            )
            self.assertEqual(ver["id"], "ver-async-1")
            rel = await client.create_release(
                "ws-1",
                "bun-async",
                "stable",
                {"versionId": "ver-async-1", "expectedRevision": "2", "unevaluatedReason": "ok"},
                "k-rel",
            )
            self.assertEqual(rel["revision"], "3")
            loop = await client.start_learning_loop("ws-1", "bun-async", key="k-start")
            self.assertEqual(loop["status"], "running")
            recheck = await client.recheck_learning_tasks("ws-1", "bun-async", [])
            self.assertEqual(recheck, {"taskIds": []})
            closed = await client.close_operation("ws-1", "op-1")
            self.assertEqual(closed["status"], "closed")

            seen: list[HttpRequest] = []

            def fake_transport(req: HttpRequest) -> HttpResponse:
                seen.append(req)
                return HttpResponse(200, {}, b"ok")

            custom = AsyncAcclimateClient(
                "https://service.example", "tok", "scope", transport=fake_transport
            )
            self.assertEqual(await custom.health(), "ok")
            self.assertEqual(len(seen), 1)

        asyncio.run(run())

    def test_async_acclimate_job(self) -> None:
        async def run() -> None:
            with tempfile.TemporaryDirectory() as tmp:
                cache_dir = os.path.join(os.path.realpath(tmp), "cache")
                conn = "a7100000-0000-4000-8000-000000000001"
                receipt_client = AcclimateClient(self.server.url, "tok", "receipts")
                reporter = DeliveryReporter(receipt_client, "ws-1", conn)
                try:
                    acclimate = AsyncAcclimate(
                        self.server.url,
                        "ws-1",
                        "tok",
                        cache_dir=cache_dir,
                        connection_id=conn,
                    )
                    self.assertEqual(acclimate.client.connection_id, conn)
                    job = await acclimate.job(
                        "Support", version_id="ver-async-1", reporter=reporter
                    )
                    self.assertEqual(job.version["version"]["id"], "ver-async-1")
                    self.assertEqual(job.instructions, "Async agent policy.")
                    self.assertIn("Async agent policy.", job.system_prompt)
                    receipt = job.report_started()
                    self.assertIsNotNone(receipt)
                    self.assertEqual(receipt["stage"], "started")
                    async with await job.prepare() as delivery:
                        self.assertIn("Async agent policy.", delivery.system_prompt)
                    await job.cleanup()
                finally:
                    reporter.wait(1)
                    reporter.close()

        asyncio.run(run())

    def test_cancelled_prepare_cleans_up_orphaned_delivery(self) -> None:
        from acclimate.async_client import _run_prepare_cancellable

        started = threading.Event()
        release = threading.Event()
        cleaned = threading.Event()

        class FakeDelivery:
            def cleanup(self) -> None:
                cleaned.set()

        def slow_stage():
            started.set()
            release.wait(timeout=2)
            return FakeDelivery()

        async def run() -> None:
            task = asyncio.create_task(_run_prepare_cancellable(slow_stage))
            await asyncio.to_thread(started.wait, 2)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            release.set()

        asyncio.run(run())
        self.assertTrue(cleaned.wait(timeout=2))


if __name__ == "__main__":
    unittest.main()
