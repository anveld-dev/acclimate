"""Run with python3 executor/tests/sandbox.py from the repository root."""

import json
import os
import shutil
import subprocess
import sys
import threading
import time
import unittest
import uuid
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def build_test_image(cleanup, *args, env_var=None):
    existing = os.environ.get(env_var, "").strip() if env_var else ""
    if existing:
        return docker("image", "inspect", "--format", "{{.Id}}", existing)
    tag = "acclimate-executor-test:" + uuid.uuid4().hex
    image = docker("build", "-q", "-t", tag, *args)
    cleanup(docker, "image", "rm", tag)
    return image


def docker_available():
    if not shutil.which("docker"):
        return False
    try:
        return (
            subprocess.run(
                ["docker", "info"], capture_output=True, timeout=20
            ).returncode
            == 0
        )
    except subprocess.TimeoutExpired:
        return False


def gate_required():
    """True where a missing prerequisite must fail the gate instead of skipping it.

    GitHub Actions sets CI=true. ACCLIMATE_TEST_REQUIRE=1 asks for the same anywhere,
    and any other value, such as ACCLIMATE_TEST_REQUIRE=0, keeps the local skips in a
    shell that has CI set.
    """
    explicit = os.environ.get("ACCLIMATE_TEST_REQUIRE", "").strip().lower()
    if explicit:
        return explicit in ("1", "true", "yes")
    return os.environ.get("CI", "").strip().lower() in ("1", "true")


def required_error(reason):
    return RuntimeError(
        reason + "\nThis gate is required here (CI or ACCLIMATE_TEST_REQUIRE=1), so it fails instead of skipping."
    )


def unavailable(reason):
    """Skip a gate whose prerequisite is missing, or fail it where the gate is required."""
    if gate_required():
        raise required_error(reason)
    raise unittest.SkipTest(reason)


def requires_docker(cls):
    """Class decorator: without a Docker daemon, skip the class locally and fail it where required."""
    if docker_available():
        return cls
    if not gate_required():
        return unittest.skip("Docker daemon unavailable")(cls)

    def refuse(cls):
        raise required_error("Docker daemon unavailable")

    # unittest reports a failing setUpClass as an error and exits non-zero.
    cls.setUpClass = classmethod(refuse)
    return cls


@requires_docker
class SandboxGate(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.runner = build_test_image(
            cls.addClassCleanup, "executor/runner", env_var="ACCLIMATE_TEST_RUNNER_IMAGE"
        )
        cls.executor = build_test_image(
            cls.addClassCleanup, "-f", "executor/Dockerfile", ".", env_var="ACCLIMATE_TEST_EXECUTOR_IMAGE"
        )

    def exercise(self, runtime, case):
        expected = uuid.uuid4().hex
        lease = str(uuid.uuid4())
        name = "executor-test-" + lease
        volume = docker("volume", "create")
        offered = threading.Event()
        done = threading.Event()
        heartbeat_seen = threading.Event()
        errors = []
        results = []
        beats = []
        expired_container = []
        test = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                try:
                    body = json.loads(
                        self.rfile.read(int(self.headers["Content-Length"]))
                    )
                    code, reply = self.dispatch(body)
                except Exception as error:
                    errors.append(error)
                    done.set()
                    code, reply = 500, {}
                self.send_response(code)
                self.end_headers()
                if code != 204:
                    try:
                        self.wfile.write(json.dumps(reply).encode())
                    except BrokenPipeError:
                        pass

            def dispatch(self, body):
                action = self.path.split("/")[-1]
                token = self.headers["Authorization"]
                if action == "leases":
                    test.assertEqual(token, "Bearer executor-token")
                    test.assertEqual(body["waitSeconds"], 25)
                    test.assertEqual(body["executor"]["runnerImage"], test.runner)
                    if offered.is_set():
                        if case == "expired" and expired_container:
                            test.assertFalse(
                                docker(
                                    "ps",
                                    "-aq",
                                    "--filter",
                                    "id=" + expired_container[0],
                                )
                            )
                            done.set()
                        return 204, {}
                    offered.set()
                    return 200, dict(
                        leaseId=lease,
                        leaseToken="lease-token",
                        heartbeatSeconds=1,
                        kind="rollout",
                        harness="chat",
                        bundle={"files": []},
                        input="test",
                        taskModel="task",
                        limits=dict(
                            maxTokens=2 if case == "cap" else 20,
                            timeoutSeconds=5 if case == "timeout" else 90,
                        ),
                        provider=dict(baseUrl=url, apiKey="provider-key"),
                    )
                if action == "completions":
                    test.assertEqual(token, "Bearer provider-key")
                    test.assertEqual(body["model"], "task")
                    test.assertIs(body["store"], False)
                    test.assertEqual(
                        body["messages"],
                        [
                            {"role": "system", "content": ""},
                            {"role": "user", "content": "test"},
                        ],
                    )
                    if case == "scored":
                        (container,) = docker(
                            "ps",
                            "-q",
                            "--filter",
                            "ancestor=" + test.runner,
                            "--filter",
                            "volume=" + volume,
                        ).splitlines()
                        test.assertEqual(
                            docker(
                                "inspect",
                                "-f",
                                "{{.HostConfig.NetworkMode}}",
                                container,
                            ),
                            "none",
                        )
                        if runtime == "runsc":
                            test.assertEqual(docker("inspect", "-f", "{{.HostConfig.Runtime}}", container), runtime)
                        test.assertNotEqual(docker("exec", container, "id", "-u"), "0")
                        test.assertEqual(
                            docker(
                                "inspect", "-f", "{{.HostConfig.MemorySwap}}", container
                            ),
                            str(256 * 1024 * 1024),
                        )
                        # The lease request succeeded, so the health check passes.
                        docker("exec", name, "acclimate-executor", "--health")
                        docker("kill", "--signal=TERM", name)
                        docker(
                            "exec",
                            container,
                            "node",
                            "-e",
                            "fetch('http://192.0.2.1',{signal:AbortSignal.timeout(1500)}).then(()=>process.exit(1),()=>{})",
                        )
                        # Pass the marker over stdin so the inspection adds no file or environment value.
                        probe = Path(__file__).with_name("inspect.mjs").read_text()
                        subprocess.run(
                            [
                                "docker",
                                "exec",
                                "-u",
                                "0",
                                "-i",
                                container,
                                "node",
                                "--input-type=module",
                                "-e",
                                probe,
                            ],
                            input=json.dumps([expected]),
                            text=True,
                            check=True,
                        )
                        test.assertTrue(
                            heartbeat_seen.wait(5),
                            "Timed out waiting for executor heartbeat",
                        )
                    if case == "expired":
                        (container,) = docker(
                            "ps",
                            "-q",
                            "--filter",
                            "volume=" + volume,
                            "--filter",
                            "ancestor=" + test.runner,
                        ).splitlines()
                        expired_container.append(container)
                        done.wait(30)
                    if case == "timeout":
                        time.sleep(10)
                    if case == "invalid-reply":
                        return 200, {"usage": {"prompt_tokens": 3, "completion_tokens": 2}}
                    if case == "upstream":
                        return 502, {"message": "provider-key"}
                    if case == "context":
                        return 400, {"error": {"code": "context_length_exceeded"}}
                    return 200, {
                        "choices": [
                            {
                                "finish_reason": "length"
                                if case == "length"
                                else "stop",
                                "message": {
                                    "content": None if case == "null" else expected
                                },
                            }
                        ],
                        "usage": {"prompt_tokens": 1, "completion_tokens": 1},
                    }
                test.assertEqual(token, "Bearer lease-token")
                if action == "heartbeat":
                    beats.append(1)
                    heartbeat_seen.set()
                    if case == "expired" and expired_container:
                        return 409, {}
                    return 200, {}
                if action == "output":
                    test.assertEqual(
                        body["stop"],
                        {
                            "cap": "token-limit",
                            "length": "token-limit",
                            "null": "invalid-output",
                            "context": "invalid-output",
                        }.get(case, "completed"),
                    )
                    test.assertEqual(len(body["gatewayLog"]), 1)
                    test.assertNotIn("provider-key", json.dumps(body))
                    return 200, {"grader": {"type": "exact", "expected": expected}}
                test.assertEqual(action, "result")
                results.append(body)
                done.set()
                return 200, {}

        server = ThreadingHTTPServer(("0.0.0.0", 0), Handler)
        url = f"http://host.docker.internal:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            docker(
                "run",
                "-d",
                "--rm",
                "--name",
                name,
                "--add-host",
                "host.docker.internal:host-gateway",
                "-v",
                "/var/run/docker.sock:/var/run/docker.sock",
                "-v",
                volume + ":/var/lib/acclimate-executor",
                "-e",
                "ACCLIMATE_SANDBOX_VOLUME=" + volume,
                "-e",
                "ACCLIMATE_PROVIDER_HTTP_HOSTS=host.docker.internal", "-e",
                "ACCLIMATE_EXECUTOR_SERVICE=" + url,
                "-e",
                "ACCLIMATE_SANDBOX_RUNTIME=" + runtime,
                "-e",
                "ACCLIMATE_RUNNER_IMAGE=" + self.runner,
                "-e",
                "ACCLIMATE_EXECUTOR_TOKEN=executor-token",
                self.executor,
            )
            self.assertTrue(done.wait(100), "Timed out waiting for result")
            if errors:
                raise errors[0]
            if case == "expired":
                self.assertFalse(results)
                return
            (result,) = results
            if case in ("upstream", "timeout", "invalid-reply"):
                # A reply the gateway cannot use will not clear by waiting.
                self.assertEqual(
                    result["error"]["code"],
                    "provider-rejected" if case == "invalid-reply" else "gateway-upstream",
                    result["error"]["message"],
                )
                self.assertNotEqual(result["error"]["message"], result["error"]["code"])
                self.assertNotIn("provider-key", json.dumps(result))
                self.assertNotIn("verdict", result)
                if case == "invalid-reply":
                    self.assertEqual(result["tokens"], {"task": {"input": 3, "output": 2},
                                                        "judge": {"input": 0, "output": 0}})
            else:
                self.assertEqual(result["verdict"]["passed"], case == "scored")
                count = 0 if case == "context" else 1
                self.assertEqual(
                    result["tokens"]["task"], {"input": count, "output": count}
                )
                if case in ("context", "null", "length"):
                    self.assertTrue(result["verdict"]["reasons"])
                if case == "scored":
                    self.assertTrue(beats)
                    for _ in range(50):
                        if not docker("ps", "-q", "--filter", "name=" + name):
                            break
                        time.sleep(0.1)
                    else:
                        self.fail("Worker did not exit after draining")
        finally:
            unwinding = sys.exc_info()[0] is not None
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            attached = subprocess.run(
                ["docker", "ps", "-aq", "--filter", "volume=" + volume],
                capture_output=True,
                text=True,
            ).stdout.split()
            for container in attached:
                subprocess.run(["docker", "rm", "-f", container], capture_output=True)
            server.shutdown()
            server.server_close()
            if unwinding:
                subprocess.run(["docker", "volume", "rm", volume], capture_output=True)
            else:
                docker("volume", "rm", volume)

    def test_rollouts(self):
        runtime = os.environ.get("ACCLIMATE_SANDBOX_RUNTIME", "docker")
        for case in (
            "scored",
            "cap",
            "length",
            "null",
            "context",
            "timeout",
            "upstream",
            "invalid-reply",
            "expired",
        ):
            with self.subTest(case=case):
                self.exercise(runtime, case)

    def start_alone(self, runtime, url, token):
        """Run an executor in the foreground until it exits."""
        volume = docker("volume", "create")
        name = "executor-test-" + uuid.uuid4().hex
        try:
            return subprocess.run(
                ["docker", "run", "--rm", "--name", name,
                 "--add-host", "host.docker.internal:host-gateway",
                 "-v", "/var/run/docker.sock:/var/run/docker.sock",
                 "-v", volume + ":/var/lib/acclimate-executor",
                 "-e", "ACCLIMATE_SANDBOX_VOLUME=" + volume,
                 "-e", "ACCLIMATE_EXECUTOR_SERVICE=" + url,
                 "-e", "ACCLIMATE_SANDBOX_RUNTIME=" + runtime,
                 "-e", "ACCLIMATE_RUNNER_IMAGE=" + self.runner,
                 "-e", "ACCLIMATE_EXECUTOR_TOKEN=" + token,
                 self.executor],
                capture_output=True, text=True, timeout=120)
        finally:
            unwinding = sys.exc_info()[0] is not None
            subprocess.run(["docker", "rm", "-f", name], capture_output=True)
            # Removing the volume fails if the preflight left a sandbox behind.
            if unwinding:
                subprocess.run(["docker", "volume", "rm", volume], capture_output=True)
            else:
                docker("volume", "rm", volume)

    def test_missing_runtime_stops_the_executor_at_startup(self):
        if "runsc" in json.loads(docker("info", "--format", "{{json .Runtimes}}")):
            self.skipTest("runsc is registered")
        started = time.monotonic()
        result = self.start_alone("runsc", "http://127.0.0.1:9", "executor-secret")
        self.assertEqual(result.returncode, 78, result.stderr)
        self.assertIn("Sandbox preflight failed: could not create a sandbox container", result.stderr)
        self.assertIn("`runsc` runtime registered", result.stderr)
        self.assertIn("--host-uds=open", result.stderr)
        self.assertLess(time.monotonic() - started, 60)

    def test_refused_credential_stops_the_executor(self):
        requests = []

        class Refuse(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                requests.append(self.path)
                self.send_response(401)
                self.send_header("Content-Length", "0")
                self.end_headers()

        server = ThreadingHTTPServer(("0.0.0.0", 0), Refuse)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        token = "secret-" + uuid.uuid4().hex
        try:
            # The plain Docker preflight passes, so the executor reaches the service.
            result = self.start_alone(
                "docker", f"http://host.docker.internal:{server.server_port}", token)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(result.returncode, 78, result.stderr)
        self.assertEqual(requests, ["/internal/executor/leases"])
        self.assertIn("refused the executor credential (HTTP 401)", result.stderr)
        self.assertIn("acclimate-service --create-executor-token", result.stderr)
        self.assertNotIn(token, result.stderr)


if __name__ == "__main__":
    unittest.main()
