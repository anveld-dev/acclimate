"""Stdlib-only fake HTTP server helpers for Python SDK unit tests."""

from __future__ import annotations

from collections.abc import Callable
from contextlib import contextmanager
import hashlib
import http.server
import json
import threading
from typing import Any
from urllib.parse import urlsplit

RequestHandler = Callable[
    [str, str, dict[str, str], bytes],
    tuple[int, bytes | dict[str, Any] | list[Any], dict[str, str]]
    | tuple[int, bytes | dict[str, Any] | list[Any]]
    | None,
]


def canonical_payload_bytes(payload: dict[str, Any]) -> bytes:
    """Encode ``payload`` using the service's canonical digest format."""
    canonical = {
        "schemaVersion": payload["schemaVersion"],
        "files": [
            {"path": file["path"], "kind": file["kind"], "text": file["text"]}
            for file in payload["files"]
        ],
    }
    return (json.dumps(canonical, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def payload_sha256(raw: bytes) -> str:
    return "sha256:" + hashlib.sha256(raw).hexdigest()


class FakeHttpServer:
    """In-process ``ThreadingHTTPServer`` wrapping a callable request handler."""

    def __init__(self, handler: RequestHandler):
        outer = self

        class _Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                return

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length) if length else b""
                headers = {k.lower(): v for k, v in self.headers.items()}
                result = handler(self.command, self.path, headers, body)
                if result is None:
                    return
                if len(result) == 3:
                    status, response_body, response_headers = result
                else:
                    status, response_body = result
                    response_headers = {}
                if isinstance(response_body, bytes):
                    raw = response_body
                else:
                    raw = json.dumps(response_body).encode("utf-8")
                    response_headers = {"Content-Type": "application/json", **response_headers}
                try:
                    self.send_response(status)
                    for key, value in response_headers.items():
                        self.send_header(key, value)
                    if raw or status != 304:
                        self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    if raw:
                        self.wfile.write(raw)
                except (BrokenPipeError, ConnectionResetError):
                    return

            do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _handle

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        outer.url = f"http://127.0.0.1:{self.server.server_port}"
        outer.port = self.server.server_port

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


@contextmanager
def serve_fake_http(handler: RequestHandler):
    """Context manager yielding a running ``FakeHttpServer``."""
    server = FakeHttpServer(handler)
    try:
        yield server
    finally:
        server.close()


def path_only(raw_path: str) -> str:
    return urlsplit(raw_path).path
