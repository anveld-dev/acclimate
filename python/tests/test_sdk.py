import hashlib
import http.client
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
import urllib.error
from unittest.mock import Mock, patch

try:
    from _fake_service import FakeHttpServer, path_only
except ImportError:
    from tests._fake_service import FakeHttpServer, path_only
from acclimate import (
    AcclimateClient,
    ApiError,
    Delivery,
    DeliveryError,
    DeliveryReporter,
    HttpRequest,
    HttpResponse,
    PreparedDelivery,
    TransportError,
    UsageError,
    prepare_files,
    resolve_and_cache,
    system_prompt,
    validate_payload,
)

FIXTURES = Path(__file__).resolve().parents[2] / "contracts" / "fixtures"
PAYLOAD = (FIXTURES / "bundle-v1.json").read_bytes()
VERSION = json.loads((FIXTURES / "version-v1.json").read_bytes())
RESOLUTION = json.loads((FIXTURES / "resolve-v1.json").read_bytes())


class FakeSdkService:
    def __init__(self):
        self.reset()

    def reset(self):
        self.calls = []
        self.mode = "ok"
        self.last_history_path = None

    def handle(self, method: str, raw_path: str, headers: dict[str, str], body: bytes):
        if method == "POST":
            self.calls.append((body, headers.get("idempotency-key")))
            if len(self.calls) == 1:
                return 503, b"{}"
            return 201, b'{"id":"b1"}'
        path = path_only(raw_path)
        if "/releases?" in raw_path:
            self.last_history_path = raw_path
            if "limit=0" in raw_path:
                return 400, {"error": {"code": "invalid_content", "message": "bad"}}
            if "beforeRevision=denied" in raw_path:
                return 403, {"error": {"code": "denied", "message": "no"}}
            return 200, {"items": [], "nextBeforeRevision": None}
        if self.mode == "deny":
            return 403, {"error": {"code": "denied", "message": "no", "requestId": "r1"}}
        if self.mode == "unavailable":
            return 503, b"{}"
        if self.mode in ("bad_gateway", "gateway_timeout"):
            return (502 if self.mode == "bad_gateway" else 504), b"{}"
        if self.mode == "redirect":
            return 302, b"", {"Location": "http://127.0.0.1:1/"}
        if path.endswith("/payload"):
            return 200, (PAYLOAD if self.mode != "bad" else b"{}")
        if "/channels/" in path:
            if headers.get("if-none-match") == '"1"':
                return 304, b"", {"ETag": '"1"'}
            return 200, RESOLUTION, {"ETag": '"1"'}
        return 200, VERSION


class SDKTest(unittest.TestCase):
    def test_release_history_query_and_errors(self):
        client = self.client
        page = client.list_releases("p", "b", "stable", limit=100, before_revision="a&b")
        self.assertEqual(page, {"items": [], "nextBeforeRevision": None})
        self.assertTrue(self.service.last_history_path.endswith("limit=100&beforeRevision=a%26b"))
        for options, status, code in [({"limit": 0}, 400, "invalid_content"), ({"before_revision": "denied"}, 403, "denied")]:
            with self.assertRaises(ApiError) as caught:
                client.list_releases("p", "b", "stable", **options)
            self.assertEqual((caught.exception.status, caught.exception.code), (status, code))

    @classmethod
    def setUpClass(cls):
        cls.service = FakeSdkService()
        cls.server = FakeHttpServer(cls.service.handle)

    @classmethod
    def tearDownClass(cls):
        cls.server.close()

    def setUp(self):
        self.service.reset()
        self.client = AcclimateClient(self.server.url, "secret", "principal")
        # Retried writes back off between attempts. No test here waits for real.
        self.retry_sleep = self.enterContext(patch("acclimate._http._sleep"))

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
        self.assertEqual(len(self.service.calls), 2)
        self.assertEqual(*self.service.calls)
        self.retry_sleep.assert_called_once()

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
            self.service.mode = "unavailable"
            with self.assertRaises(ApiError):
                resolve_and_cache(self.client, "p", "b1", **kw)
            self.service.mode = "deny"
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
            cache_dir = Path(os.path.realpath(tmp)) / "cache"
            kw = dict(cache_dir=str(cache_dir), channel="stable")
            resolve_and_cache(self.client, "p", "b1", **kw)
            stale_entry = cache_dir / ("a" * 64)
            stale_entry.write_text("{}", encoding="utf-8")
            stale_entry.chmod(0o600)
            os.utime(stale_entry, (1, 1))
            with patch("acclimate.delivery.os.listdir", listdir), patch("acclimate.delivery.os.unlink", unlink):
                version = resolve_and_cache(self.client, "p", "b1", max_cache_bytes=1, **kw)
            self.assertEqual(version["version"]["digest"], VERSION["digest"])
            self.assertFalse(stale_entry.exists())
            # Active payload, version index, and channel mapping entries remain protected from eviction.
            self.assertEqual(len(os.listdir(cache_dir)), 3)

    def test_connection_scoped_client_records_the_connection_like_typescript(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            kw = dict(cache_dir=tmp + "/cache", channel="stable")
            self.assertNotIn("connection", resolve_and_cache(self.client, "p", "b1", **kw))
            connection = "0D6B1E8C-0000-4000-8000-000000000001"
            scoped = AcclimateClient(self.server.url, "secret", "principal",
                                     connection_id=connection)
            verified = resolve_and_cache(scoped, "p", "b1", **kw)
            self.assertEqual(verified["connection"], {"workspaceId": "p", "connectionId": connection.lower()})
            self.service.mode = "unavailable"
            with self.assertRaises(ApiError):
                resolve_and_cache(scoped, "p", "b1", **kw)

    def test_offline_pinned_version_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            kw = dict(cache_dir=os.path.realpath(tmp) + "/cache", version_id=VERSION["id"])
            self.assertFalse(resolve_and_cache(self.client, "p", "b1", **kw)["stale"])
            self.service.mode = "unavailable"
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
                self.service.mode = mode
                proxied = resolve_and_cache(
                    self.client, "p", "b1", **kw, offline={"pinned_version_id": VERSION["id"]}
                )
                self.assertTrue(proxied["stale"])

    def test_integrity_and_redirect(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = os.path.realpath(tmp)
            self.service.mode = "bad"
            with self.assertRaises(DeliveryError) as e:
                resolve_and_cache(
                    self.client, "p", "b1", cache_dir=tmp, version_id="v1"
                )
            self.assertEqual(e.exception.code, "digest_mismatch")
            self.service.mode = "redirect"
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

    def test_connection_id_isolates_cache_keys_and_unsafe_cache_codes(self):
        from acclimate.delivery import _key

        conn_a = "0d6b1e8c-0000-4000-8000-000000000001"
        conn_b = "0d6b1e8c-0000-4000-8000-000000000002"
        url = self.server.url
        unscoped = AcclimateClient(url, "secret", "shared-scope")
        scoped_a = AcclimateClient(url, "secret", "shared-scope", connection_id=conn_a)
        scoped_b = AcclimateClient(url, "secret", "shared-scope", connection_id=conn_b)
        self.assertEqual(
            len({
                _key(unscoped, "p", "b1", "channel", "stable"),
                _key(scoped_a, "p", "b1", "channel", "stable"),
                _key(scoped_b, "p", "b1", "channel", "stable"),
            }),
            3,
        )
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(os.path.realpath(tmp))
            bad_cache = root / "bad-cache"
            bad_cache.mkdir(mode=0o755)
            bad_cache.chmod(0o755)
            with self.assertRaises(DeliveryError) as cache_err:
                resolve_and_cache(unscoped, "p", "b1", cache_dir=str(bad_cache), version_id="v1")
            self.assertEqual(cache_err.exception.code, "unsafe_cache")

            bad_dest = root / "bad-dest"
            bad_dest.mkdir(mode=0o755)
            bad_dest.chmod(0o755)
            bundle = {
                "version": VERSION,
                "payload": json.loads(PAYLOAD),
                "resolvedAt": 0,
                "stale": False,
            }
            with self.assertRaises(DeliveryError) as dest_err:
                prepare_files(bundle, str(bad_dest))
            self.assertEqual(dest_err.exception.code, "unsafe_destination")

            for bad_max in (True, False, 1.5, 0, -1, 1024 * 1024 * 1024 + 1):
                with self.subTest(max_cache_bytes=bad_max), self.assertRaises(UsageError) as err:
                    resolve_and_cache(
                        unscoped,
                        "p",
                        "b1",
                        cache_dir=str(root / "c"),
                        channel="stable",
                        max_cache_bytes=bad_max,  # type: ignore[arg-type]
                    )
                self.assertEqual(err.exception.field, "max_cache_bytes")

    def test_private_dir_and_prepare_files_reraise_eacces_without_conversion(self):
        import errno
        from acclimate.delivery import _private_dir

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(os.path.realpath(tmp)) / "blocked"
            target.mkdir(mode=0o700)
            real_open = os.open

            def deny_target(path, flags, *args, **kwargs):
                if path == target.name:
                    raise PermissionError(errno.EACCES, "permission denied")
                return real_open(path, flags, *args, **kwargs)

            with patch("acclimate.delivery.os.open", side_effect=deny_target):
                with self.assertRaises(PermissionError):
                    _private_dir(str(target), code="unsafe_cache")

            bundle = {
                "version": VERSION,
                "payload": {
                    "schemaVersion": 1,
                    "files": [{"path": "sub/file.md", "kind": "instruction", "text": "hi"}],
                },
                "resolvedAt": 0,
                "stale": False,
            }
            dest = Path(os.path.realpath(tmp)) / "dest"
            dest.mkdir(mode=0o700)
            (dest / "sub").mkdir(mode=0o700)

            def deny_subdir(path, flags, *args, **kwargs):
                if path == "sub" and "dir_fd" in kwargs:
                    raise PermissionError(errno.EPERM, "operation not permitted")
                return real_open(path, flags, *args, **kwargs)

            with patch("acclimate.delivery.os.open", side_effect=deny_subdir):
                with self.assertRaises(PermissionError):
                    prepare_files(bundle, str(dest))

    def test_corrupt_cache_self_heals_online_and_reraises_when_stale(self):
        import base64
        from acclimate.delivery import _key

        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(os.path.realpath(tmp)) / "cache"
            kw = dict(cache_dir=str(cache_dir), channel="stable")
            resolve_and_cache(self.client, "p", "b1", **kw)

            channel_key = _key(self.client, "p", "b1", "channel", "stable")
            payload_key = _key(self.client, "p", "b1", VERSION["id"], VERSION["digest"])

            # Corrupt channel mapping -> healed online.
            (cache_dir / channel_key).write_text("{not-json", encoding="utf-8")
            healed = resolve_and_cache(self.client, "p", "b1", **kw)
            self.assertEqual(healed["version"]["digest"], VERSION["digest"])
            self.assertIsInstance(json.loads((cache_dir / channel_key).read_text()), dict)

            # Corrupt payload variants -> unlinked & healed when online.
            corrupt_payloads = [
                "{not-json",
                "[]",
                json.dumps({"payloadBytes": "not!base64!"}),
                json.dumps({"payloadBytes": base64.b64encode(b"x" * (1048576 + 1)).decode()}),
                json.dumps({"payloadBytes": base64.b64encode(b"{}").decode()}),
                " " * (2 * 1024 * 1024 + 10),
            ]
            for raw in corrupt_payloads:
                with self.subTest(prefix=raw[:20]):
                    (cache_dir / payload_key).write_text(raw, encoding="utf-8")
                    recovered = resolve_and_cache(self.client, "p", "b1", **kw)
                    self.assertEqual(recovered["payload"]["schemaVersion"], 1)
                    stored = json.loads((cache_dir / payload_key).read_text())
                    self.assertIn("payloadBytes", stored)

            # Offline pinned read -> unlinks corrupt entry and re-raises.
            resolve_and_cache(self.client, "p", "b1", cache_dir=str(cache_dir), version_id=VERSION["id"])
            (cache_dir / payload_key).write_text(
                json.dumps({"payloadBytes": base64.b64encode(b"{}").decode()}),
                encoding="utf-8",
            )
            self.service.mode = "unavailable"
            with self.assertRaises(DeliveryError) as err:
                resolve_and_cache(
                    self.client,
                    "p",
                    "b1",
                    cache_dir=str(cache_dir),
                    version_id=VERSION["id"],
                    offline={"pinned_version_id": VERSION["id"]},
                )
            self.assertEqual(err.exception.code, "digest_mismatch")
            self.assertFalse((cache_dir / payload_key).exists())

    def test_prepared_files_fd_cap_concurrent_cleanup_and_partial_oserror(self):
        import errno

        files = [
            {"path": f"dir_{i // 8}/sub_{i % 4}/file_{i}.md", "kind": "instruction", "text": f"doc {i}"}
            for i in range(128)
        ]
        bundle = {
            "version": VERSION,
            "payload": {"schemaVersion": 1, "files": files},
            "resolvedAt": 0,
            "stale": False,
        }
        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(os.path.realpath(tmp)) / "staged"
            before_fds = len(os.listdir("/dev/fd")) if os.path.isdir("/dev/fd") else None
            prepared = prepare_files(bundle, str(dest))
            self.assertIsInstance(prepared._root_fd, int)
            self.assertGreater(len(prepared._created), 128)
            if before_fds is not None:
                during_fds = len(os.listdir("/dev/fd"))
                self.assertLess(during_fds - before_fds, 10)

            barrier = threading.Barrier(4)
            errors: list[BaseException] = []

            def worker():
                try:
                    barrier.wait()
                    prepared.cleanup()
                except BaseException as exc:
                    errors.append(exc)

            threads = [threading.Thread(target=worker) for _ in range(4)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(errors, [])
            self.assertIsNone(prepared._root_fd)
            self.assertEqual(list(dest.iterdir()), [])
            if before_fds is not None:
                self.assertLessEqual(len(os.listdir("/dev/fd")), before_fds + 1)

            # Unexpected OSError on one entry cleans remaining items and closes root_fd before re-raising.
            dest2 = Path(os.path.realpath(tmp)) / "partial"
            partial = prepare_files(
                {
                    "version": VERSION,
                    "payload": {
                        "schemaVersion": 1,
                        "files": [
                            {"path": "a.md", "kind": "instruction", "text": "a"},
                            {"path": "b.md", "kind": "instruction", "text": "b"},
                        ],
                    },
                    "resolvedAt": 0,
                    "stale": False,
                },
                str(dest2),
            )
            real_unlink = os.unlink

            def fail_one_unlink(name, *, dir_fd=None):
                if name == "b.md":
                    raise PermissionError(errno.EACCES, "blocked")
                return real_unlink(name, dir_fd=dir_fd)

            with patch("acclimate.delivery.os.unlink", side_effect=fail_one_unlink):
                with self.assertRaises(PermissionError):
                    partial.cleanup()
            self.assertIsNone(partial._root_fd)
            self.assertFalse((dest2 / "a.md").exists())
            self.assertTrue((dest2 / "b.md").exists())

    def test_client_request_error_mapping_and_strict_init(self):
        # HTTPException -> transport.unreachable, retried on keyed mutations
        attempts = 0

        def http_exc_transport(req: HttpRequest, *, raw: bool = False) -> HttpResponse:
            nonlocal attempts
            attempts += 1
            raise http.client.IncompleteRead(b"half")

        with patch.object(self.client, "_send_urllib", side_effect=http_exc_transport):
            with self.assertRaises(TransportError) as err:
                self.client.list_bundles("p")
            self.assertEqual(err.exception.code, "transport.unreachable")

        client_retry = AcclimateClient(
            self.server.url, "secret", "scope", retries=1
        )
        with patch.object(client_retry, "_send_urllib", side_effect=http_exc_transport):
            with self.assertRaises(TransportError) as err:
                client_retry.create_bundle("p", {"name": "demo"}, "k1")
            self.assertEqual(err.exception.code, "transport.unreachable")
        self.assertEqual(attempts, 3)

        # TimeoutError and URLError(TimeoutError) -> transport.timeout (both urllib & custom transport)
        for exc in (TimeoutError("read timed out"), urllib.error.URLError(TimeoutError("connect timed out"))):
            with self.subTest(exc=type(exc).__name__):
                with patch.object(self.client, "_send_urllib", side_effect=exc):
                    with self.assertRaises(TransportError) as err:
                        self.client.list_bundles("p")
                    self.assertEqual(err.exception.code, "transport.timeout")
                custom = AcclimateClient(
                    "https://service.example", "tok", "scope", retries=0,
                    transport=lambda _req, e=exc: (_ for _ in ()).throw(e),
                )
                with self.assertRaises(TransportError) as err:
                    custom.list_bundles("p")
                self.assertEqual(err.exception.code, "transport.timeout")

        # 2xx invalid UTF-8 / JSON -> ApiError(status, "invalid_response", ..., request_id)
        for bad_body in (b"\xff\xfe", b"{not-json"):
            bad_client = AcclimateClient(
                "https://service.example",
                "tok",
                "scope",
                retries=0,
                transport=lambda _req, body=bad_body: HttpResponse(200, {"X-Request-Id": "req-bad"}, body),
            )
            with self.assertRaises(ApiError) as api_err:
                bad_client.list_bundles("p")
            self.assertEqual(
                (api_err.exception.status, api_err.exception.code, str(api_err.exception), api_err.exception.request_id),
                (200, "invalid_response", "Response body is not valid UTF-8 JSON", "req-bad"),
            )

        # Strict __init__ validation
        for bad_url in ("https://[::1", "https://example.com:notaport", "ftp://example.com", "https:///"):
            with self.assertRaises(UsageError) as err:
                AcclimateClient(bad_url, "tok", "scope")
            self.assertEqual(err.exception.field, "base_url")

        bad_options = [
            ({"retries": True}, "retries"),
            ({"retries": 4}, "retries"),
            ({"retries": 1.0}, "retries"),
            ({"timeout": True}, "timeout"),
            ({"timeout": float("nan")}, "timeout"),
            ({"timeout": float("inf")}, "timeout"),
            ({"timeout": "5"}, "timeout"),
            ({"max_payload_bytes": True}, "max_payload_bytes"),
            ({"max_payload_bytes": 1.5}, "max_payload_bytes"),
            ({"max_payload_bytes": 0}, "max_payload_bytes"),
            ({"max_json_response_bytes": True}, "max_json_response_bytes"),
            ({"max_json_response_bytes": 100.0}, "max_json_response_bytes"),
            ({"max_json_response_bytes": 8388609}, "max_json_response_bytes"),
        ]
        for kwargs, field in bad_options:
            with self.subTest(kwargs=kwargs), self.assertRaises(UsageError) as err:
                AcclimateClient("https://service.example", "tok", "scope", **kwargs)
            self.assertEqual(err.exception.field, field)

    def test_prepare_materialize_false_and_destination_guard(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(os.path.realpath(tmp)) / "cache"
            delivery = self.client.prepare("p", "b1", channel="stable", cache_dir=cache, materialize=False)
            self.assertIsInstance(delivery, Delivery)
            self.assertNotIsInstance(delivery, PreparedDelivery)
            self.assertFalse(hasattr(delivery, "directory"))
            self.assertEqual(delivery.version["version"]["id"], VERSION["id"])
            self.assertEqual(delivery.system_prompt, system_prompt(delivery.version["payload"]))
            delivery.cleanup()

            with self.assertRaises(UsageError) as err:
                self.client.prepare(
                    "p", "b1", channel="stable", cache_dir=cache, destination=Path(tmp) / "dest", materialize=False
                )
            self.assertEqual(err.exception.field, "destination")


if __name__ == "__main__":
    unittest.main()
