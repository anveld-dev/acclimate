import hashlib
import http.server
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import Mock, patch
from acclimate import (
    AcclimateClient,
    ApiError,
    DeliveryError,
    DeliveryReporter,
    prepare_files,
    resolve_and_cache,
    system_prompt,
    validate_payload,
)

FIXTURES = Path(__file__).resolve().parents[2] / "contracts" / "fixtures"
PAYLOAD = (FIXTURES / "bundle-v1.json").read_bytes()
VERSION = json.loads((FIXTURES / "version-v1.json").read_bytes())
RESOLUTION = json.loads((FIXTURES / "resolve-v1.json").read_bytes())


class Handler(http.server.BaseHTTPRequestHandler):
    calls = []
    mode = "ok"

    def log_message(self, *args):
        pass

    def do_POST(self):
        data = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.calls.append((data, self.headers.get("Idempotency-Key")))
        if len(self.calls) == 1:
            self.reply(503, b"{}")
            return
        self.reply(201, b'{"id":"b1"}')

    def do_GET(self):
        if "/releases?" in self.path:
            Handler.last_history_path = self.path
            if "limit=0" in self.path:
                self.reply(400, b'{"error":{"code":"invalid_content","message":"bad"}}')
            elif "beforeRevision=denied" in self.path:
                self.reply(403, b'{"error":{"code":"denied","message":"no"}}')
            else:
                self.reply(200, b'{"items":[],"nextBeforeRevision":null}')
            return
        if self.mode == "deny":
            self.reply(
                403, b'{"error":{"code":"denied","message":"no","requestId":"r1"}}'
            )
            return
        if self.mode == "unavailable":
            self.reply(503, b"{}")
            return
        if self.mode in ("bad_gateway", "gateway_timeout"):
            self.reply(502 if self.mode == "bad_gateway" else 504, b"{}")
            return
        if self.mode == "redirect":
            self.send_response(302)
            self.send_header("Location", "http://127.0.0.1:1/")
            self.end_headers()
            return
        if self.path.endswith("/payload"):
            self.reply(200, PAYLOAD if self.mode != "bad" else b"{}")
            return
        if "/channels/" in self.path:
            if self.headers.get("If-None-Match") == '"1"':
                self.send_response(304)
                self.send_header("ETag", '"1"')
                self.end_headers()
                return
            self.reply(200, json.dumps(RESOLUTION).encode(), '"1"')
            return
        self.reply(200, json.dumps(VERSION).encode())

    def reply(self, status, body, etag=None):
        self.send_response(status)
        if etag:
            self.send_header("ETag", etag)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class SDKTest(unittest.TestCase):
    def test_release_history_query_and_errors(self):
        client = self.client
        page = client.list_releases("p", "b", "stable", limit=100, before_revision="a&b")
        self.assertEqual(page, {"items": [], "nextBeforeRevision": None})
        self.assertTrue(Handler.last_history_path.endswith("limit=100&beforeRevision=a%26b"))
        for options, status, code in [({"limit": 0}, 400, "invalid_content"), ({"before_revision": "denied"}, 403, "denied")]:
            with self.assertRaises(ApiError) as caught:
                client.list_releases("p", "b", "stable", **options)
            self.assertEqual((caught.exception.status, caught.exception.code), (status, code))

    @classmethod
    def setUpClass(cls):
        cls.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def setUp(self):
        Handler.calls = []
        Handler.mode = "ok"
        self.client = AcclimateClient(
            "http://127.0.0.1:%d" % self.server.server_port, "secret", "principal"
        )

    def test_prepare_scopes_delivery_and_cleanup_to_the_real_job(self):
        self.client.connection_id = "a7100000-0000-4000-8000-000000000001"
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp).resolve() / "cache"
            reporter = Mock()
            with self.client.prepare("p", "b1", channel="stable", cache_dir=cache, reporter=reporter) as job:
                self.assertEqual(job.version["version"]["digest"], VERSION["digest"])
                self.assertFalse(hasattr(job, "bundle"))
                self.assertEqual(job.instructions, "\n\n".join(
                    file["text"] for file in job.version["payload"]["files"] if file["kind"] == "instruction"))
                self.assertEqual(job.system_prompt, system_prompt(job.version["payload"]))
                self.assertEqual(job.skill_files, [file for file in job.files if file["kind"] == "skill"])
                self.assertTrue(Path(job.files[0]["absolutePath"]).exists())
                binding = reporter.bind.return_value
                binding.report_prepared.assert_called_once_with()
                binding.report_started.assert_not_called()
                binding.report_started.return_value = {"eventId": "one-start", "stage": "started"}
                receipt = job.report_started()
                self.assertEqual(receipt, binding.report_started.return_value)
                receipt["eventId"] = "modified caller copy"
                self.assertEqual(job.report_started()["eventId"], "one-start")
                binding.report_started.assert_called_once_with()
            self.assertFalse(Path(job.directory).exists())
            job.cleanup()
            destination = Path(tmp).resolve() / "job"
            with self.client.prepare("p", "b1", version_id=VERSION["id"], cache_dir=cache, destination=destination) as pinned:
                self.assertEqual(pinned.version["version"]["id"], job.version["version"]["id"])
                retained = destination / "app-result.json"
                retained.write_text("ok")
            self.assertEqual(retained.read_text(), "ok")
            self.assertFalse(Path(pinned.files[0]["absolutePath"]).exists())

    def test_prepared_job_retries_a_refused_start_with_the_original_identity(self):
        release = threading.Event()
        events = []
        now = [1_700_000_000]
        writer = Mock()

        def send(project, integration, receipt):
            release.wait(2)
            events.append(receipt)

        writer.report_delivery_receipt.side_effect = send
        self.client.connection_id = "a7100000-0000-4000-8000-000000000001"
        reporter = DeliveryReporter(writer, "p", "a7100000-0000-4000-8000-000000000001", max_queue=1, clock=lambda: now[0])
        try:
            with tempfile.TemporaryDirectory() as temp, self.client.prepare(
                "p", "b1", channel="stable", cache_dir=Path(temp).resolve() / "cache",
                reporter=reporter,
            ) as job:
                with patch("acclimate.receipts.uuid.uuid4", return_value="first-start-id"):
                    self.assertIsNone(job.report_started())
                now[0] += 60
                self.assertIsNone(job.report_started())
                release.set()
                self.assertTrue(reporter.wait(2))
                accepted = job.report_started()
                self.assertEqual(accepted["eventId"], "first-start-id")
                self.assertEqual(accepted["occurredAt"], "2023-11-14T22:13:20Z")
                self.assertEqual(job.report_started(), accepted)
                self.assertTrue(reporter.wait(2))
                self.assertEqual(job.report_started(), accepted)
                self.assertEqual([r for r in events if r["stage"] == "started"], [accepted])
        finally:
            release.set()
            reporter.close()

    def test_retry_same_bytes_and_key(self):
        self.client.create_bundle("p", {"name": "café"}, "key")
        self.assertEqual(len(Handler.calls), 2)
        self.assertEqual(*Handler.calls)

    def test_fixture_cache_policy_and_files(self):
        self.assertEqual(
            "sha256:" + hashlib.sha256(PAYLOAD).hexdigest(), VERSION["digest"]
        )
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            kw = dict(cache_dir=tmp + "/cache", channel="stable")
            v = resolve_and_cache(self.client, "p", "b1", **kw)
            self.assertFalse(v["stale"])
            self.assertFalse(resolve_and_cache(self.client, "p", "b1", **kw)["stale"])
            Handler.mode = "unavailable"
            with self.assertRaises(ApiError):
                resolve_and_cache(self.client, "p", "b1", **kw)
            Handler.mode = "deny"
            with self.assertRaises(ApiError) as e:
                resolve_and_cache(self.client, "p", "b1", **kw)
            self.assertEqual(
                (e.exception.code, e.exception.request_id), ("denied", "r1")
            )
            with prepare_files(v, tmp + "/out") as prepared:
                self.assertTrue(prepared.files)
                self.assertTrue(Path(prepared.files[0]["absolutePath"]).is_file())
            self.assertFalse(Path(prepared.files[0]["absolutePath"]).exists())

    def test_eviction_tolerates_entries_another_job_removed_first(self):
        real_listdir, real_unlink = os.listdir, os.unlink

        def listdir(fd):
            return [*real_listdir(fd), "0" * 64]

        def unlink(name, *, dir_fd=None):
            real_unlink(name, dir_fd=dir_fd)  # Another thread sharing the cache evicts it first.
            real_unlink(name, dir_fd=dir_fd)

        with tempfile.TemporaryDirectory() as tmp:
            kw = dict(cache_dir=os.path.realpath(tmp) + "/cache", channel="stable")
            resolve_and_cache(self.client, "p", "b1", **kw)
            with patch("acclimate.delivery.os.listdir", listdir), patch("acclimate.delivery.os.unlink", unlink):
                version = resolve_and_cache(self.client, "p", "b1", max_cache_bytes=1, **kw)
            self.assertEqual(version["version"]["digest"], VERSION["digest"])

    def test_connection_scoped_client_records_the_connection_like_typescript(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            kw = dict(cache_dir=tmp + "/cache", channel="stable")
            self.assertNotIn("connection", resolve_and_cache(self.client, "p", "b1", **kw))
            connection = "0D6B1E8C-0000-4000-8000-000000000001"
            scoped = AcclimateClient("http://127.0.0.1:%d" % self.server.server_port, "secret", "principal",
                                     connection_id=connection)
            verified = resolve_and_cache(scoped, "p", "b1", **kw)
            self.assertEqual(verified["connection"], {"workspaceId": "p", "connectionId": connection.lower()})
            Handler.mode = "unavailable"
            with self.assertRaises(ApiError):
                resolve_and_cache(scoped, "p", "b1", **kw)

    def test_offline_pinned_version_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            kw = dict(cache_dir=os.path.realpath(tmp) + "/cache", version_id=VERSION["id"])
            self.assertFalse(resolve_and_cache(self.client, "p", "b1", **kw)["stale"])
            Handler.mode = "unavailable"
            with self.assertRaises(ApiError):
                resolve_and_cache(self.client, "p", "b1", **kw)
            with self.assertRaises(ApiError):
                resolve_and_cache(self.client, "p", "b1", **kw, offline={"pinned_version_id": "other"})
            pinned = resolve_and_cache(
                self.client, "p", "b1", **kw, offline={"pinned_version_id": VERSION["id"]}
            )
            self.assertTrue(pinned["stale"])
            self.assertEqual(pinned["version"]["id"], VERSION["id"])
            # A reverse proxy in front of a stopped service answers 502 or 504.
            for mode in ("bad_gateway", "gateway_timeout"):
                Handler.mode = mode
                proxied = resolve_and_cache(
                    self.client, "p", "b1", **kw, offline={"pinned_version_id": VERSION["id"]}
                )
                self.assertTrue(proxied["stale"])

    def test_integrity_and_redirect(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            Handler.mode = "bad"
            with self.assertRaises(DeliveryError) as e:
                resolve_and_cache(
                    self.client, "p", "b1", cache_dir=tmp, version_id="v1"
                )
            self.assertEqual(e.exception.code, "digest_mismatch")
            Handler.mode = "redirect"
            with self.assertRaises(ApiError) as e:
                self.client.get_version("p", "b1", "v1")
            self.assertEqual(e.exception.status, 302)

    def test_existing_directory_permissions_are_not_changed(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            directory = tmp + "/existing"
            os.mkdir(directory)
            os.chmod(directory, 0o755)
            with self.assertRaises(DeliveryError):
                resolve_and_cache(
                    self.client, "p", "b1", cache_dir=directory, version_id="v1"
                )
            self.assertEqual(os.stat(directory).st_mode & 0o777, 0o755)
            bundle = {
                "version": VERSION,
                "payload": json.loads(PAYLOAD),
                "resolvedAt": 0,
                "stale": False,
            }
            with self.assertRaises(DeliveryError):
                prepare_files(bundle, directory)
            self.assertEqual(os.stat(directory).st_mode & 0o777, 0o755)

    def test_unsafe_paths_and_symlinks(self):
        for paths in [("a", "A"), ("a", "a/b"), ("../x",), ("CON.txt",)]:
            with self.subTest(paths=paths), self.assertRaises(DeliveryError):
                validate_payload(
                    {
                        "schemaVersion": 1,
                        "files": [
                            {"path": p, "kind": "skill", "text": ""} for p in paths
                        ],
                    }
                )
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            os.symlink(tmp, tmp + "/link")
            with self.assertRaises(DeliveryError):
                resolve_and_cache(
                    self.client,
                    "p",
                    "b1",
                    cache_dir=tmp + "/link/cache",
                    version_id="v1",
                )

    def test_reporter_bound_verified_version_stays_pure_serializable_data(self):
        import copy
        from acclimate import Job

        writer = Mock()
        self.client.connection_id = "a7100000-0000-4000-8000-000000000001"
        reporter = DeliveryReporter(writer, "p", "a7100000-0000-4000-8000-000000000001")
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cache = Path(tmp).resolve() / "cache"
                version = resolve_and_cache(
                    self.client, "p", "b1", channel="stable", cache_dir=str(cache), reporter=reporter
                )
                self.assertNotIn("reporter", version)
                cloned = copy.deepcopy(version)
                self.assertEqual(cloned, version)
                encoded = json.dumps(version)
                self.assertEqual(json.loads(encoded)["version"]["id"], VERSION["id"])
                job = Job(version)
                self.assertEqual(
                    job.instructions,
                    "\n\n".join(
                        f["text"] for f in version["payload"]["files"] if f["kind"] == "instruction"
                    ),
                )
                self.assertEqual(job.system_prompt, system_prompt(version["payload"]))
                dest = Path(tmp).resolve() / "staged"
                with prepare_files(version, str(dest)):
                    pass
                self.assertTrue(reporter.wait(2))
                stages = [call.args[2]["stage"] for call in writer.report_delivery_receipt.call_args_list]
                self.assertIn("prepared", stages)
        finally:
            reporter.close()

    def test_custom_transport_seam_handles_retries_etag_and_errors_without_sockets(self):
        from acclimate import HttpRequest, HttpResponse, TransportError

        seen: list[HttpRequest] = []
        responses = [
            HttpResponse(status=503, headers={"x-request-id": "r-retry"}, body=b'{"error":{"code":"busy","message":"try again"}}'),
            HttpResponse(status=200, headers={"content-type": "application/json"}, body=b'{"id":"b1","name":"demo"}'),
            HttpResponse(status=304, headers={"etag": '"rev-2"'}, body=b""),
            HttpResponse(status=403, headers={"x-request-id": "r-deny"}, body=b'{"error":{"code":"forbidden","message":"nope"}}'),
        ]

        def fake_transport(req: HttpRequest) -> HttpResponse:
            seen.append(req)
            return responses.pop(0)

        client = AcclimateClient(
            "https://service.example", "tok", "scope", retries=2, transport=fake_transport
        )
        bundle = client.create_bundle("p", {"name": "demo"}, "idem-1")
        self.assertEqual(bundle["id"], "b1")
        self.assertEqual(len(seen), 2)
        self.assertEqual(seen[0].body, seen[1].body)
        self.assertEqual(seen[0].headers["Idempotency-Key"], "idem-1")

        resolved, etag, not_modified = client.resolve_channel("p", "b1", "stable", etag='"rev-2"')
        self.assertIsNone(resolved)
        self.assertEqual(etag, '"rev-2"')
        self.assertTrue(not_modified)
        self.assertEqual(seen[2].headers["If-None-Match"], '"rev-2"')

        with self.assertRaises(ApiError) as err:
            client.list_bundles("p")
        self.assertEqual((err.exception.status, err.exception.code, err.exception.request_id), (403, "forbidden", "r-deny"))

        # Custom transport errors outside OSError (e.g. httpx.ConnectError) map to TransportError and retry.
        attempts = 0

        def flaky_transport(req: HttpRequest) -> HttpResponse:
            nonlocal attempts
            attempts += 1
            raise RuntimeError("custom client connect failure")

        failing = AcclimateClient(
            "https://service.example", "tok", "scope", retries=1, transport=flaky_transport
        )
        with self.assertRaises(TransportError):
            failing.create_bundle("p", {"name": "demo"}, "idem-2")
        self.assertEqual(attempts, 2)


if __name__ == "__main__":
    unittest.main()
