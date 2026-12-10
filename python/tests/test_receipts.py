import os
from pathlib import Path
import subprocess
import sys
from threading import Event
import time
import unittest
from acclimate.receipts import DeliveryReporter

BUNDLE = {"version": {"id": "v", "digest": "sha256:" + "a" * 64}}


class Client:
    def __init__(self):
        self.events = []
        self.fail = True

    def report_delivery_receipt(self, workspace, connection, receipt):
        self.events.append(receipt.copy())
        if self.fail:
            raise OSError("offline")


class ReceiptTests(unittest.TestCase):
    def test_bind_rejects_a_version_from_another_scope(self):
        reporter = DeliveryReporter(Client(), "p", "i")
        scoped = {"version": {"id": "v", "bundleId": "b", "digest": BUNDLE["version"]["digest"]},
                  "connection": {"workspaceId": "p", "connectionId": "I"}}
        reporter.bind("b", scoped, "cache")  # connection IDs compare case-insensitively
        for wrong in ({**scoped, "connection": {"workspaceId": "other", "connectionId": "i"}},
                      {**scoped, "connection": {"workspaceId": "p", "connectionId": "other"}},
                      {**scoped, "version": {**scoped["version"], "bundleId": "other"}}):
            with self.assertRaisesRegex(Exception, "Delivery scope must match reporter scope"):
                reporter.bind("b", wrong, "cache")
        with self.assertRaisesRegex(Exception, "verified version"):
            reporter.bind("b", {}, "cache")

    def test_lazy_worker_retry_keeps_event_and_expiry_drops(self):
        clock = [100000.0]
        client = Client()
        reporter = DeliveryReporter(client, "p", "i", clock=lambda: clock[0])
        self.assertFalse(reporter.worker_started)
        bound = reporter.bind("b", BUNDLE, "cache")
        bound.report("verified")
        self.assertTrue(reporter.wait())
        original = client.events[0]
        self.assertEqual(reporter.pending_count, 1)
        client.fail = False
        reporter.flush()
        self.assertTrue(reporter.wait())
        self.assertEqual(original, client.events[1])
        client.fail = True
        started = bound.report_started()
        self.assertTrue(reporter.wait())
        self.assertEqual(started, client.events[-1])
        count = len(client.events)
        clock[0] += 86401
        reporter.flush()
        self.assertTrue(reporter.wait())
        self.assertEqual(count, len(client.events))
        self.assertEqual(reporter.pending_count, 0)
        self.assertTrue(reporter.close())

    def test_arrivals_drain_while_failed_events_do_not_spin(self):
        entered, release = Event(), Event()
        client = Client()
        def send(project, integration, receipt):
            client.events.append(receipt.copy())
            if len(client.events) == 1:
                entered.set()
                self.assertTrue(release.wait(2))
                raise OSError("offline")
        client.report_delivery_receipt = send
        reporter = DeliveryReporter(client, "p", "i")
        bound = reporter.bind("b", BUNDLE, "cache")
        try:
            bound.report("verified")
            self.assertTrue(entered.wait(1))
            bound.report_prepared()
            bound.report_started()
            release.set()
            self.assertTrue(reporter.wait())
            self.assertEqual([e["stage"] for e in client.events], ["verified", "prepared", "started"])
            self.assertEqual(reporter.pending_count, 1)
            reporter.flush()
            self.assertTrue(reporter.wait())
            self.assertEqual(client.events[0], client.events[3])
        finally:
            release.set()
            reporter.close()

    def test_close_stops_claiming_and_wait_is_bounded(self):
        entered, release = Event(), Event()
        client = Client()
        def send(project, integration, receipt):
            client.events.append(receipt)
            entered.set()
            release.wait(2)
        client.report_delivery_receipt = send
        reporter = DeliveryReporter(client, "p", "i", max_queue=2)
        bound = reporter.bind("b", BUNDLE, "cache")
        try:
            bound.report("verified")
            self.assertTrue(entered.wait(1))
            bound.report_prepared()
            bound.report_started()  # bounded queue drops the third event
            self.assertEqual(reporter.pending_count, 2)
            before = time.monotonic()
            self.assertFalse(reporter.wait(0.02))
            self.assertFalse(reporter.close(0.02))
            self.assertLess(time.monotonic() - before, 0.5)
            self.assertFalse(reporter.flush())
            bound.report_started()  # close is failure-isolated
            release.set()
            self.assertTrue(reporter.close(1))
            self.assertEqual(len(client.events), 1)
        finally:
            release.set()
            reporter.close()

    def test_stuck_client_does_not_hold_interpreter_exit(self):
        code = '''
from threading import Event
from acclimate.receipts import DeliveryReporter
entered = Event()
class Stuck:
    def report_delivery_receipt(self, *args):
        entered.set()
        Event().wait()
r = DeliveryReporter(Stuck(), "p", "i")
r.bind("b", {"version": {"id": "v", "digest": "d"}}, "cache").report("verified")
assert entered.wait(1)
assert not r.wait(0.02)
CLOSE
print("exited", flush=True)
'''
        env = dict(os.environ, PYTHONPATH=str(Path(__file__).resolve().parents[1]))
        for close in ("", "assert not r.close(0.02)"):
            with self.subTest(close=bool(close)):
                result = subprocess.run([sys.executable, "-c", code.replace("CLOSE", close)],
                                        env=env, capture_output=True, text=True, timeout=3)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), "exited")

    def test_impossible_stages_and_unbounded_wait_rejected(self):
        reporter = DeliveryReporter(Client(), "p", "i")
        bound = reporter.bind("b", BUNDLE, "cache")
        for stage in ("resolved", "downloaded"):
            with self.assertRaises(ValueError):
                bound.report(stage)
        for timeout in (-1, float("inf"), 31):
            with self.assertRaises(ValueError):
                reporter.wait(timeout)
            with self.assertRaises(ValueError):
                reporter.close(timeout)
        reporter.close()

    def test_report_started_once_retries_refused_event_with_original_identity(self):
        entered, release = Event(), Event()
        now = [1_700_000_000.0]
        client = Client()

        def send(workspace, connection, receipt):
            entered.set()
            release.wait(2)
            client.events.append(receipt.copy())

        client.report_delivery_receipt = send
        reporter = DeliveryReporter(client, "p", "i", max_queue=1, clock=lambda: now[0])
        bound = reporter.bind("b", BUNDLE, "cache")
        try:
            bound.report("verified")
            self.assertTrue(entered.wait(1))
            self.assertIsNone(bound.report_started_once())
            now[0] += 120.0
            self.assertIsNone(bound.report_started_once())
            release.set()
            self.assertTrue(reporter.wait(2))
            first = bound.report_started_once()
            self.assertIsNotNone(first)
            self.assertEqual(first["occurredAt"], "2023-11-14T22:13:20Z")
            self.assertEqual(bound.report_started_once(), first)
            self.assertTrue(reporter.wait(2))
            started_events = [e for e in client.events if e["stage"] == "started"]
            self.assertEqual(started_events, [first])
        finally:
            release.set()
            reporter.close()

    def test_bindings_follow_version_lifetime_and_clock_errors_never_escape(self):
        import gc
        from acclimate.receipts import _BINDINGS, lookup_delivery_binding, register_delivery_binding

        def broken_clock():
            raise RuntimeError("clock broke")

        reporter = DeliveryReporter(Client(), "p", "i", clock=broken_clock)
        try:
            bound = reporter.bind("b", BUNDLE, "cache")
            self.assertIsNone(bound.report_started_once())
            self.assertIsNone(bound.report("verified"))

            # Keep >256 versions alive simultaneously: none may be evicted.
            live = [
                register_delivery_binding(dict(BUNDLE), reporter.bind("b", BUNDLE, "cache"))
                for _ in range(300)
            ]
            self.assertIsNotNone(lookup_delivery_binding(live[0]))
            self.assertIsNotNone(lookup_delivery_binding(live[-1]))
            live_ids = {id(v) for v in live}
            live.clear()
            gc.collect()
            self.assertTrue(live_ids.isdisjoint(_BINDINGS.keys()))
        finally:
            reporter.close()

    def test_bound_reporter_isolates_nested_version_and_resolution_dicts(self):
        client = Client()
        client.fail = False
        reporter = DeliveryReporter(client, "p", "i")
        try:
            version = {
                "version": {"id": "v1", "digest": "sha256:" + "a" * 64},
                "resolution": {"channel": "stable", "revision": "7", "version": {"id": "v1"}},
                "resolvedAt": 1_700_000_000_000,
                "stale": False,
            }
            bound = reporter.bind("b", version, "network")
            version["version"]["id"] = "mutated"
            version["resolution"]["channel"] = "canary"
            receipt = bound.report("verified")
            self.assertIsNotNone(receipt)
            self.assertEqual(receipt["versionId"], "v1")
            self.assertEqual(receipt["channel"], "stable")
            self.assertTrue(reporter.wait(2))
            self.assertEqual(client.events[-1]["versionId"], "v1")
            self.assertEqual(client.events[-1]["channel"], "stable")
        finally:
            reporter.close()

    def test_enqueue_deduplicates_ready_failed_and_active_event_ids(self):
        entered, release = Event(), Event()
        client = Client()

        def send(workspace, connection, receipt):
            client.events.append(receipt.copy())
            entered.set()
            release.wait(2)
            if client.fail:
                raise OSError("offline")

        client.report_delivery_receipt = send
        reporter = DeliveryReporter(client, "p", "i", max_queue=10)
        try:
            sample = {
                "eventId": "dup-1",
                "connectionId": "i",
                "workspaceId": "p",
                "bundleId": "b",
                "versionId": "v",
                "digest": "sha256:" + "a" * 64,
                "stage": "verified",
                "occurredAt": "2026-01-01T00:00:00Z",
                "source": "cache",
            }
            self.assertTrue(reporter._enqueue(sample))
            self.assertTrue(entered.wait(1))
            # Duplicate while active in-flight is rejected.
            self.assertFalse(reporter._enqueue(sample))
            release.set()
            self.assertTrue(reporter.wait(2))
            # Failed event remains retained and duplicate eventId is rejected.
            self.assertEqual(reporter.pending_count, 1)
            self.assertFalse(reporter._enqueue(sample))

            # Duplicate in _ready queue is rejected before worker processes it.
            entered.clear()
            release.clear()
            first = {**sample, "eventId": "queued-1"}
            second = {**sample, "eventId": "queued-2"}
            self.assertTrue(reporter._enqueue(first))
            self.assertTrue(entered.wait(1))
            self.assertTrue(reporter._enqueue(second))
            self.assertFalse(reporter._enqueue(second))
            release.set()
            self.assertTrue(reporter.wait(2))
        finally:
            release.set()
            reporter.close()
