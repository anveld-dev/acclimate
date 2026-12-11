"""pull saves a published payload for local evaluation, without application code.

Set ACCLIMATE_TEST_PULL_BIN to a command, such as the TypeScript ``acclimate`` executable or
``python -I -m acclimate``, to run the same checks against it.
"""
import errno
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import os
import shlex
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit

from acclimate import delivery
from acclimate.pull import main

try:
    from test_private_dir import _system_symlink_ancestor
except ImportError:
    from tests.test_private_dir import _system_symlink_ancestor

BUNDLE = "11111111-1111-4111-8111-111111111111"
VERSION = "22222222-2222-4222-8222-222222222222"
PAYLOAD = {"schemaVersion": 1, "files": [{"path": "instructions.md", "kind": "instruction", "text": "Answer briefly.\n"}]}


class PullTests(unittest.TestCase):
    def setUp(self):
        body = (json.dumps(PAYLOAD, separators=(",", ":")) + "\n").encode()
        version = {"id": VERSION, "bundleId": BUNDLE, "parentVersionId": None,
                   "digest": "sha256:" + hashlib.sha256(body).hexdigest(), "createdAt": "2026-11-19T12:00:00Z"}

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_GET(self):
                route = urlsplit(self.path).path
                if self.headers.get("Authorization") != "Bearer PRIVATE_CANARY":
                    data, status = json.dumps({"error": {"code": "unauthenticated", "message": "no", "requestId": "x"}}).encode(), 401
                elif route.endswith("/workspaces/project/bundles"):
                    items = [{"id": BUNDLE, "name": "Support agent"}]
                    data, status = json.dumps({"items": items, "nextCursor": None}).encode(), 200
                elif route.endswith(f"/bundles/{BUNDLE}/channels/stable/releases"):
                    data, status = json.dumps({"items": [{"channel": "stable", "revision": "3", "version": version}]}).encode(), 200
                elif route.endswith(f"/versions/{VERSION}/payload"):
                    data, status = body, 200
                elif route.endswith(f"/versions/{VERSION}"):
                    data, status = json.dumps(version).encode(), 200
                else:
                    data, status = json.dumps({"error": {"code": "not_found", "message": "missing", "requestId": "x"}}).encode(), 404
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        configuration = self.root / "configuration"
        configuration.mkdir(mode=0o700)
        token = configuration / "read-token"
        token.write_text("PRIVATE_CANARY\n")
        token.chmod(0o600)
        self.config = configuration / "pull.json"
        self.config.write_text(json.dumps({
            "schemaVersion": 1, "serviceUrl": f"http://127.0.0.1:{self.server.server_address[1]}",
            "workspaceId": "project", "scope": "evaluator", "tokenFile": str(token),
            "cacheDir": str(self.root / "journals")}))
        self.config.chmod(0o600)
        self.empty = self.root / "no-application"
        self.empty.mkdir()

    def invoke(self, args, env=None, *, cache_dir=None):
        if command := os.environ.get("ACCLIMATE_TEST_PULL_BIN"):
            environ = {**os.environ, **(env or {}), "HOME": str(self.root)}
            run = subprocess.run([*shlex.split(command), *args], cwd=self.empty, text=True,
                                 capture_output=True, env=environ)
            return run.returncode, run.stdout, run.stderr
        output, errors = io.StringIO(), io.StringIO()
        environ = {**(env or {}), "HOME": str(self.root)}
        status = main(
            args,
            env=environ,
            stdout=output,
            stderr=errors,
            cache_dir=cache_dir,
        )
        return status, output.getvalue(), errors.getvalue()

    def test_pull_writes_a_new_private_payload_without_application_code(self):
        out = self.root / "candidate.json"
        status, output, errors = self.invoke(["pull", "--config", str(self.config), "--bundle", BUNDLE, "--out", str(out)])
        self.assertEqual(status, 0, output)
        result = json.loads(output)
        self.assertEqual((result["versionId"], result["revision"], result["files"]), (VERSION, "3", 1))
        self.assertTrue(errors.startswith("Saved stable (version "), errors)
        self.assertEqual(json.loads(out.read_text()), PAYLOAD)
        self.assertEqual(out.stat().st_mode & 0o777, 0o600)
        status, output, errors = self.invoke(["pull", "--config", str(self.config), "--bundle", BUNDLE, "--out", str(out)])
        self.assertEqual(status, 2)
        self.assertIn("already exists", errors)
        self.assertEqual(json.loads(output)["error"]["field"], "--out")

    def test_pull_reads_the_environment_and_finds_the_bundle_by_name(self):
        out = self.root / "named.json"
        env = {"ACCLIMATE_URL": f"http://127.0.0.1:{self.server.server_address[1]}",
               "ACCLIMATE_WORKSPACE": "project", "ACCLIMATE_TOKEN": "PRIVATE_CANARY"}
        status, output, errors = self.invoke(["pull", "--bundle", "Support agent", "--out", str(out)], env)
        self.assertEqual(status, 0, output + errors)
        self.assertEqual(json.loads(output)["bundleId"], BUNDLE)
        self.assertEqual(json.loads(out.read_text()), PAYLOAD)
        status, output, _ = self.invoke(["pull", "--bundle", "Nobody", "--out", str(self.root / "none.json")], env)
        self.assertEqual((status, json.loads(output)["error"]["code"]), (1, "bundle.missing"))
        status, output, _ = self.invoke(["pull", "--bundle", "Support agent", "--out", str(self.root / "unset.json")],
                                        {**env, "ACCLIMATE_TOKEN": ""})
        self.assertEqual((status, json.loads(output)["error"]["code"]), (1, "config.missing"))

    def test_pull_rejects_unsafe_config_permissions_schema_and_urls(self):
        # Symlink parent directory -> config.permissions
        real_dir = self.root / "real-conf"
        real_dir.mkdir(mode=0o700)
        cfg_real = real_dir / "pull.json"
        cfg_real.write_text(self.config.read_text(), encoding="utf-8")
        cfg_real.chmod(0o600)
        link_dir = self.root / "link-conf"
        os.symlink(real_dir, link_dir)
        status, output, _ = self.invoke(
            ["pull", "--config", str(link_dir / "pull.json"), "--bundle", BUNDLE, "--out", str(self.root / "o1.json")]
        )
        self.assertEqual((status, json.loads(output)["error"]["code"]), (1, "config.permissions"))

        # Boolean schemaVersion: true -> config.schema
        bad_schema = real_dir / "bool-schema.json"
        cfg_data = json.loads(self.config.read_text())
        cfg_data["schemaVersion"] = True
        bad_schema.write_text(json.dumps(cfg_data), encoding="utf-8")
        bad_schema.chmod(0o600)
        status, output, _ = self.invoke(
            ["pull", "--config", str(bad_schema), "--bundle", BUNDLE, "--out", str(self.root / "o2.json")]
        )
        self.assertEqual((status, json.loads(output)["error"]["code"]), (1, "config.schema"))

        # Oversized config file -> config.permissions
        oversized = real_dir / "oversized.json"
        oversized.write_text(" " * 70000, encoding="utf-8")
        oversized.chmod(0o600)
        status, output, _ = self.invoke(
            ["pull", "--config", str(oversized), "--bundle", BUNDLE, "--out", str(self.root / "o3.json")]
        )
        self.assertEqual((status, json.loads(output)["error"]["code"]), (1, "config.permissions"))

        # Non-localhost HTTP URL -> config.url
        bad_url = real_dir / "bad-url.json"
        cfg_url = json.loads(self.config.read_text())
        cfg_url["serviceUrl"] = "http://example.com"
        bad_url.write_text(json.dumps(cfg_url), encoding="utf-8")
        bad_url.chmod(0o600)
        status, output, _ = self.invoke(
            ["pull", "--config", str(bad_url), "--bundle", BUNDLE, "--out", str(self.root / "o4.json")]
        )
        self.assertEqual((status, json.loads(output)["error"]["code"]), (1, "config.url"))

    @unittest.skipIf(os.environ.get("ACCLIMATE_TEST_PULL_BIN"), "Python-module security and link fallback test")
    def test_pull_python_url_validation_utf8_and_link_fallback(self):
        from acclimate.pull import PullError, read_pull_config

        conf_dir = self.root / "py-conf"
        conf_dir.mkdir(mode=0o700)
        base_cfg = json.loads(self.config.read_text())

        # Invalid UTF-8 config -> config.schema
        bad_utf8 = conf_dir / "bad-utf8.json"
        bad_utf8.write_bytes(b"\xff\xfe")
        bad_utf8.chmod(0o600)
        with self.assertRaises(PullError) as err:
            read_pull_config(str(bad_utf8))
        self.assertEqual(err.exception.detail["code"], "config.schema")

        # Empty-host / malformed URLs -> config.url
        for url in ("https:///", "https://[::1", "https://example.com:notaport"):
            bad_url_file = conf_dir / "bad-url.json"
            bad_url_file.write_text(json.dumps({**base_cfg, "serviceUrl": url}), encoding="utf-8")
            bad_url_file.chmod(0o600)
            with self.assertRaises(PullError) as url_err:
                read_pull_config(str(bad_url_file))
            self.assertEqual(url_err.exception.detail["code"], "config.url")

        # Atomic link fallback on EPERM still writes 0o600 file and refuses clobbering.
        fallback_out = self.root / "fallback.json"
        with patch("acclimate.pull.os.link", side_effect=OSError(errno.EPERM, "hardlinks forbidden")):
            status, output, _ = self.invoke(
                ["pull", "--config", str(self.config), "--bundle", BUNDLE, "--out", str(fallback_out)]
            )
        self.assertEqual(status, 0, output)
        self.assertEqual(json.loads(fallback_out.read_text()), PAYLOAD)
        self.assertEqual(fallback_out.stat().st_mode & 0o777, 0o600)
        with patch("acclimate.pull.os.link", side_effect=OSError(errno.EXDEV, "cross device")):
            status, output, _ = self.invoke(
                ["pull", "--config", str(self.config), "--bundle", BUNDLE, "--out", str(fallback_out)]
            )
        self.assertEqual((status, json.loads(output)["error"]["code"]), (2, "usage.invalid_flag"))

        # Explicit cache_dir and injected env token work without mutating os.environ.
        env_token_cfg = conf_dir / "env-token.json"
        env_token_data = {k: v for k, v in base_cfg.items() if k != "tokenFile"}
        env_token_cfg.write_text(json.dumps(env_token_data), encoding="utf-8")
        env_token_cfg.chmod(0o600)
        parsed = read_pull_config(str(env_token_cfg), env={"ACCLIMATE_TOKEN": "INJECTED_TOK"})
        self.assertEqual(parsed["token"], "INJECTED_TOK")

        explicit_cache = self.root / "explicit-cache"
        explicit_out = self.root / "explicit-cache.json"
        env = {
            "ACCLIMATE_URL": f"http://127.0.0.1:{self.server.server_address[1]}",
            "ACCLIMATE_WORKSPACE": "project",
            "ACCLIMATE_TOKEN": "PRIVATE_CANARY",
        }
        status, output, _ = self.invoke(
            ["pull", "--bundle", BUNDLE, "--out", str(explicit_out)],
            env=env,
            cache_dir=explicit_cache,
        )
        self.assertEqual(status, 0, output)
        self.assertTrue(list(explicit_cache.iterdir()))

        # Dangling symlink at --out is never overwritten.
        dangling_out = self.root / "dangling.json"
        os.symlink(self.root / "nonexistent-target.json", dangling_out)
        status, output, _ = self.invoke(
            ["pull", "--config", str(self.config), "--bundle", BUNDLE, "--out", str(dangling_out)]
        )
        self.assertEqual((status, json.loads(output)["error"]["code"]), (2, "usage.invalid_flag"))
        self.assertFalse((self.root / "nonexistent-target.json").exists())

    def private_config(self, directory: Path) -> Path:
        """A private copy of the config and its token file in ``directory``, named by paths through it."""
        token = directory / "read-token"
        token.write_text("PRIVATE_CANARY\n")
        token.chmod(0o600)
        config = directory / "pull.json"
        config.write_text(json.dumps({**json.loads(self.config.read_text()), "tokenFile": str(token)}))
        config.chmod(0o600)
        return config

    def pull_with(self, config: Path, out: str):
        status, output, _ = self.invoke(
            ["pull", "--config", str(config), "--bundle", BUNDLE, "--out", str(self.root / out)]
        )
        return status, json.loads(output)

    def test_pull_reads_a_config_whose_path_crosses_a_system_symlink(self):
        # macOS ships /tmp and /var (the parent of tempfile.gettempdir()) as root-owned symlinks.
        bases = [
            base for base in dict.fromkeys(("/tmp", tempfile.gettempdir()))
            if os.path.isdir(base) and _system_symlink_ancestor(base)
        ]
        if not bases:
            self.skipTest("this platform's temporary directories are not behind system symlinks")
        for index, base in enumerate(bases):
            with self.subTest(base=base):
                # Not resolved: the config and its token file are named through the symlink.
                directory = Path(self.enterContext(tempfile.TemporaryDirectory(dir=base)))
                self.assertNotEqual(directory.resolve(), directory)
                config = self.private_config(directory)
                status, result = self.pull_with(config, f"system-{index}.json")
                self.assertEqual((status, result.get("versionId")), (0, VERSION), result)

                # Crossing the system symlink relaxes nothing else on the way to the file.
                real = directory / "real"
                real.mkdir(mode=0o700)
                self.private_config(real)
                os.symlink(real, directory / "linked")
                os.symlink(config, directory / "linked.json")
                for path in (directory / "linked" / "pull.json", directory / "linked.json"):
                    with self.subTest(path=path.name, parent=path.parent.name):
                        status, result = self.pull_with(path, f"refused-{index}.json")
                        self.assertEqual((status, result["error"]["code"]), (1, "config.permissions"))
                directory.chmod(0o755)
                status, result = self.pull_with(config, f"refused-{index}.json")
                self.assertEqual((status, result["error"]["code"]), (1, "config.permissions"))
                directory.chmod(0o700)
                self.assertFalse((self.root / f"refused-{index}.json").exists())

    def test_pull_refuses_a_config_behind_a_symlink_this_user_created(self):
        real = self.root / "real-conf"
        real.mkdir(mode=0o700)
        config = self.private_config(real)
        os.symlink(real, self.root / "absolute")
        os.symlink("real-conf", self.root / "relative")
        os.symlink(config, real / "linked.json")
        refused = [self.root / "absolute" / "pull.json", self.root / "relative" / "pull.json", real / "linked.json"]
        # Root owns /tmp, but not a link this user drops into it.
        if os.path.isdir("/tmp") and os.access("/tmp", os.W_OK):
            dropped = Path("/tmp") / ("acclimate-user-link-" + os.urandom(8).hex())
            os.symlink(real, dropped)
            self.addCleanup(os.unlink, dropped)
            refused.append(dropped / "pull.json")
        for path in refused:
            with self.subTest(path=str(path)):
                status, result = self.pull_with(path, "refused.json")
                self.assertEqual((status, result["error"]["code"]), (1, "config.permissions"))
        # A token file behind such a link is refused as well.
        config.write_text(json.dumps({
            **json.loads(config.read_text()), "tokenFile": str(self.root / "absolute" / "read-token"),
        }))
        status, result = self.pull_with(config, "refused.json")
        self.assertEqual((status, result["error"]["code"]), (1, "config.permissions"))
        self.assertFalse((self.root / "refused.json").exists())

    @unittest.skipIf(os.environ.get("ACCLIMATE_TEST_PULL_BIN"), "Patches the Python module")
    def test_config_path_follows_system_symlinks_under_the_private_directory_rules(self):
        from acclimate.pull import PullError, read_pull_config

        def code(path: Path) -> str:
            with self.assertRaises(PullError) as raised:
                read_pull_config(str(path))
            return raised.exception.detail["code"]

        real = self.root / "real-conf"
        real.mkdir(mode=0o700)
        config = self.private_config(real)
        holder = self.root / "holder"
        holder.mkdir(mode=0o755)
        os.symlink("../real-conf", holder / "link")
        os.symlink(config, real / "linked.json")
        through = holder / "link" / "pull.json"
        self.assertEqual(code(through), "config.permissions")
        # A path with ".." is read lexically, as the TypeScript command reads it.
        self.assertEqual(read_pull_config(str(real / ".." / "real-conf" / "pull.json"))["token"], "PRIVATE_CANARY")

        # Stand in for root: this user's links, in directories only this user can write, count as system links.
        with patch.object(delivery, "_SYSTEM_UID", os.geteuid()), patch.object(delivery, "_runs_as_root", lambda: False):
            self.assertEqual(read_pull_config(str(through))["token"], "PRIVATE_CANARY")
            # The file itself is never a link, and its directory is still private to its owner.
            self.assertEqual(code(real / "linked.json"), "config.permissions")
            real.chmod(0o750)
            self.assertEqual(code(through), "config.permissions")
            real.chmod(0o700)
            # A link in a directory that others can write could have been planted.
            for mode in (0o777, 0o1777, 0o775):
                holder.chmod(mode)
                self.assertEqual(code(through), "config.permissions")
            holder.chmod(0o755)
            # A missing directory is reported, not created.
            self.assertEqual(code(holder / "link" / "missing" / "pull.json"), "config.unreadable")
            self.assertEqual(code(self.root / "missing" / "nested" / "pull.json"), "config.unreadable")
            self.assertEqual(code(real / "missing.json"), "config.unreadable")
            self.assertFalse((real / "missing").exists())
            self.assertFalse((self.root / "missing").exists())

    def test_pull_explains_usage_and_service_refusals(self):
        status, output, _ = self.invoke(["pull", "--config", str(self.config), "--bundle", BUNDLE])
        self.assertEqual(status, 2)
        self.assertEqual(json.loads(output)["error"]["code"], "usage.missing_flag")
        self.assertEqual(json.loads(output)["error"]["field"], "--out")
        status, output, errors = self.invoke(["pull", "--config", str(self.config), "--bundle", BUNDLE,
                                              "--channel", "beta", "--out", str(self.root / "beta.json")])
        self.assertEqual(status, 1)
        self.assertEqual(json.loads(output)["error"]["code"], "bundle.missing")
        self.assertTrue(errors.startswith("acclimate: "), errors)
        self.assertNotIn("PRIVATE_CANARY", output + errors)

if __name__ == "__main__":
    unittest.main()
