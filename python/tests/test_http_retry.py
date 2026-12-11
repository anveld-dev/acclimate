"""Retry backoff parity with the TypeScript client. No test here waits for real."""

import asyncio
from email.utils import formatdate
import threading
import unittest
from unittest.mock import patch

try:
    from _fake_service import serve_fake_http
except ImportError:
    from tests._fake_service import serve_fake_http
from acclimate import (
    AcclimateClient,
    ApiError,
    AsyncAcclimateClient,
    HttpRequest,
    HttpResponse,
    TransportError,
)
from acclimate import _http

NOW = 1_800_000_000.0
BUSY = b'{"error":{"code":"busy","message":"try again"}}'
LIMITED = b'{"error":{"code":"rate_limited","message":"slow down"}}'
CREATED = b'{"id":"b1","name":"demo"}'


class ScriptedTransport:
    """Replays responses (or raises exceptions) in order and records each request."""

    def __init__(self, *steps: HttpResponse | BaseException):
        self.steps = list(steps)
        self.seen: list[HttpRequest] = []

    def __call__(self, request: HttpRequest) -> HttpResponse:
        self.seen.append(request)
        step = self.steps.pop(0)
        if isinstance(step, BaseException):
            raise step
        return step


class RetryBackoffTest(unittest.TestCase):
    def setUp(self) -> None:
        self.delays: list[float] = []
        self.sleep_threads: list[int] = []

        def record(seconds: float) -> None:
            self.delays.append(seconds)
            self.sleep_threads.append(threading.get_ident())

        self.enterContext(patch.object(_http, "_sleep", record))
        self.enterContext(patch.object(_http, "_now", lambda: NOW))
        self.jitter = 0.5
        self.enterContext(patch.object(_http, "_random", lambda: self.jitter))

    def client(self, transport: ScriptedTransport, **options) -> AcclimateClient:
        return AcclimateClient(
            "https://service.example", "tok", "scope", transport=transport, **options
        )

    def test_5xx_backs_off_exponentially_with_jitter_between_attempts(self) -> None:
        transport = ScriptedTransport(
            HttpResponse(503, {}, BUSY), HttpResponse(502, {}, BUSY), HttpResponse(201, {}, CREATED)
        )
        bundle = self.client(transport, retries=2).create_bundle("p", {"name": "demo"}, "k1")
        self.assertEqual(bundle["id"], "b1")
        self.assertEqual(len(transport.seen), 3)
        # 50 ms doubling per attempt, plus floor(random * base) of jitter.
        self.assertEqual(self.delays, [0.075, 0.15])

    def test_jitter_adds_between_zero_and_one_base_and_backoff_caps_at_two_seconds(self) -> None:
        for jitter, expected in ((0.0, [0.05, 0.1, 0.2]), (0.999, [0.099, 0.199, 0.399])):
            with self.subTest(jitter=jitter):
                self.jitter = jitter
                self.delays.clear()
                transport = ScriptedTransport(*[HttpResponse(500, {}, BUSY)] * 4)
                with self.assertRaises(ApiError) as raised:
                    self.client(transport, retries=3).create_bundle("p", {"name": "demo"}, "k1")
                self.assertEqual(raised.exception.status, 500)
                self.assertEqual(len(transport.seen), 4)
                # No wait follows the final attempt.
                self.assertEqual(self.delays, expected)
        self.assertEqual(_http.retry_delay_seconds(10, None, 30), 2.0)

    def test_429_is_retried_and_final_once_retries_run_out(self) -> None:
        transport = ScriptedTransport(
            HttpResponse(429, {}, LIMITED), HttpResponse(201, {}, CREATED)
        )
        self.assertEqual(
            self.client(transport, retries=1).create_bundle("p", {"name": "demo"}, "k1")["id"], "b1"
        )
        self.assertEqual(self.delays, [0.075])
        self.assertEqual(transport.seen[0].body, transport.seen[1].body)
        self.assertEqual(transport.seen[1].headers["Idempotency-Key"], "k1")

        self.delays.clear()
        exhausted = ScriptedTransport(*[HttpResponse(429, {"X-Request-Id": "r1"}, LIMITED)] * 3)
        with self.assertRaises(ApiError) as raised:
            self.client(exhausted, retries=2).create_bundle("p", {"name": "demo"}, "k1")
        self.assertEqual(
            (raised.exception.status, raised.exception.code, raised.exception.request_id),
            (429, "rate_limited", "r1"),
        )
        self.assertEqual(len(exhausted.seen), 3)
        self.assertEqual(self.delays, [0.075, 0.15])

    def test_retry_after_raises_the_delay_within_the_two_second_and_timeout_caps(self) -> None:
        cases = [
            ({"Retry-After": "1"}, {}, 1.0),
            ({"retry-after": " 1.5 "}, {}, 1.5),
            # Shorter than the backoff, so the backoff stands.
            ({"Retry-After": "0"}, {}, 0.075),
            ({"Retry-After": "0.01"}, {}, 0.075),
            ({"Retry-After": "30"}, {}, 2.0),
            ({"Retry-After": "30"}, {"timeout": 0.5}, 0.5),
            ({"Retry-After": "9" * 400}, {}, 2.0),
            ({"Retry-After": formatdate(NOW + 1, usegmt=True)}, {}, 1.0),
            ({"Retry-After": formatdate(NOW + 600, usegmt=True)}, {}, 2.0),
            ({"Retry-After": formatdate(NOW - 60, usegmt=True)}, {}, 0.075),
            # Neither delta-seconds nor a date: ignored.
            ({"Retry-After": "soon"}, {}, 0.075),
            ({"Retry-After": "-5"}, {}, 0.075),
            ({"Retry-After": "1e3"}, {}, 0.075),
            ({"Retry-After": ""}, {}, 0.075),
        ]
        for status in (429, 503):
            for headers, options, expected in cases:
                with self.subTest(status=status, headers=headers, options=options):
                    self.delays.clear()
                    transport = ScriptedTransport(
                        HttpResponse(status, headers, LIMITED), HttpResponse(201, {}, CREATED)
                    )
                    self.client(transport, retries=1, **options).create_bundle(
                        "p", {"name": "demo"}, "k1"
                    )
                    self.assertEqual(self.delays, [expected])

    def test_transport_failures_back_off_and_ignore_retry_after(self) -> None:
        transport = ScriptedTransport(
            ConnectionResetError("reset"), RuntimeError("custom client failure"),
            HttpResponse(201, {}, CREATED),
        )
        self.client(transport, retries=2).create_bundle("p", {"name": "demo"}, "k1")
        self.assertEqual(self.delays, [0.075, 0.15])

        self.delays.clear()
        failing = ScriptedTransport(TimeoutError("slow"), TimeoutError("slow"))
        with self.assertRaises(TransportError) as raised:
            self.client(failing, retries=1).create_bundle("p", {"name": "demo"}, "k1")
        self.assertEqual(raised.exception.code, "transport.timeout")
        self.assertEqual(len(failing.seen), 2)
        self.assertEqual(self.delays, [0.075])

    def test_only_keyed_mutations_are_retried(self) -> None:
        for status in (429, 503):
            with self.subTest(status=status, request="read"):
                transport = ScriptedTransport(HttpResponse(status, {"Retry-After": "1"}, LIMITED))
                with self.assertRaises(ApiError) as raised:
                    self.client(transport, retries=3).list_bundles("p")
                self.assertEqual(raised.exception.status, status)
                self.assertEqual(len(transport.seen), 1)
            with self.subTest(status=status, request="mutation without a key"):
                transport = ScriptedTransport(HttpResponse(status, {"Retry-After": "1"}, LIMITED))
                with self.assertRaises(ApiError):
                    self.client(transport, retries=3).pause_learning_loop("p", "b1")
                self.assertEqual(len(transport.seen), 1)
        with self.subTest(request="read after a transport failure"):
            transport = ScriptedTransport(ConnectionResetError("reset"))
            with self.assertRaises(TransportError):
                self.client(transport, retries=3).list_bundles("p")
            self.assertEqual(len(transport.seen), 1)
        for status in (400, 409, 422):
            with self.subTest(status=status, request="keyed mutation"):
                transport = ScriptedTransport(HttpResponse(status, {"Retry-After": "1"}, LIMITED))
                with self.assertRaises(ApiError):
                    self.client(transport, retries=3).create_bundle("p", {"name": "demo"}, "k1")
                self.assertEqual(len(transport.seen), 1)
        with self.subTest(request="retries disabled"):
            transport = ScriptedTransport(HttpResponse(429, {"Retry-After": "1"}, LIMITED))
            with self.assertRaises(ApiError):
                self.client(transport, retries=0).create_bundle("p", {"name": "demo"}, "k1")
            self.assertEqual(len(transport.seen), 1)
        self.assertEqual(self.delays, [])

    def test_urllib_path_reads_retry_after_from_a_real_response(self) -> None:
        calls: list[tuple[bytes, str | None]] = []

        def handle(method: str, raw_path: str, headers: dict[str, str], body: bytes):
            calls.append((body, headers.get("idempotency-key")))
            if len(calls) == 1:
                return 429, LIMITED, {"Retry-After": "1"}
            if len(calls) == 2:
                return 503, BUSY, {"Retry-After": formatdate(NOW + 1.5, usegmt=True)}
            return 201, CREATED

        with serve_fake_http(handle) as server:
            client = AcclimateClient(server.url, "tok", "scope", retries=2)
            self.assertEqual(client.create_bundle("p", {"name": "demo"}, "k1")["id"], "b1")
        self.assertEqual(len(calls), 3)
        self.assertEqual(len(set(calls)), 1)
        # An HTTP date has whole-second resolution: NOW + 1.5 is sent as NOW + 1.
        self.assertEqual(self.delays, [1.0, 1.0])

    def test_async_client_backs_off_on_a_worker_thread(self) -> None:
        transport = ScriptedTransport(
            HttpResponse(429, {"Retry-After": "1"}, LIMITED),
            HttpResponse(503, {}, BUSY),
            HttpResponse(201, {}, CREATED),
        )
        client = AsyncAcclimateClient(
            "https://service.example", "tok", "scope", retries=2, transport=transport
        )

        async def run() -> tuple[dict, int]:
            return (
                await client.create_bundle("p", {"name": "demo"}, "k1"),
                threading.get_ident(),
            )

        bundle, loop_thread = asyncio.run(run())
        self.assertEqual(bundle["id"], "b1")
        self.assertEqual(self.delays, [1.0, 0.15])
        # The wait blocks the worker thread, never the event loop.
        self.assertNotIn(loop_thread, self.sleep_threads)

        self.delays.clear()
        exhausted = ScriptedTransport(*[HttpResponse(429, {}, LIMITED)] * 2)
        limited = AsyncAcclimateClient(
            "https://service.example", "tok", "scope", retries=1, transport=exhausted
        )
        with self.assertRaises(ApiError) as raised:
            asyncio.run(limited.create_bundle("p", {"name": "demo"}, "k1"))
        self.assertEqual(raised.exception.status, 429)
        self.assertEqual(self.delays, [0.075])
        with self.assertRaises(ApiError):
            asyncio.run(
                AsyncAcclimateClient(
                    "https://service.example", "tok", "scope", retries=3,
                    transport=ScriptedTransport(HttpResponse(429, {}, LIMITED)),
                ).list_bundles("p")
            )
        self.assertEqual(self.delays, [0.075])


if __name__ == "__main__":
    unittest.main()
