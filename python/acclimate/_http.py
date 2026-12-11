"""Low-level HTTP transport, URL, header, retry, and error-parsing helpers."""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import timezone
from email.utils import parsedate_to_datetime
import http.client
import json
import math
import random
import re
import socket
import time
from typing import IO, Any
import urllib.error
import urllib.parse
import urllib.request

from .errors import AcclimateError, ApiError, TransportError, UsageError

_IDEMPOTENCY_KEY_RE = re.compile(r"[\x20-\x7e]{1,128}")
_TRANSPORT_EXCEPTIONS = (
    TransportError,
    urllib.error.URLError,
    http.client.HTTPException,
    TimeoutError,
    socket.timeout,
    ConnectionError,
    OSError,
)
_MAX_RETRY_DELAY_MS = 2_000
_RETRY_AFTER_SECONDS_RE = re.compile(r"[0-9]+(?:\.[0-9]+)?")
# Looked up at call time so tests can observe backoff without waiting.
_sleep = time.sleep
_random = random.random
_now = time.time


@dataclass(frozen=True)
class HttpRequest:
    """An outbound HTTP request passed to a custom ``AcclimateClient`` transport.

    Custom transports must not follow HTTP redirects (so ``Authorization`` headers
    are never forwarded to another host) and should stop reading once
    ``max_response_bytes`` is exceeded.
    """

    method: str
    url: str
    headers: Mapping[str, str]
    body: bytes | None
    timeout: float
    max_response_bytes: int


@dataclass(frozen=True)
class HttpResponse:
    """A raw HTTP response returned by a custom ``AcclimateClient`` transport."""

    status: int
    headers: Mapping[str, str]
    body: bytes


# Custom transports must not follow redirects and should enforce request.max_response_bytes.
HttpTransport = Callable[[HttpRequest], HttpResponse]


def _header(headers: Mapping[str, str], name: str, default: str | None = None) -> str | None:
    direct = headers.get(name)
    if direct is not None:
        return direct
    target = name.lower()
    for key, value in headers.items():
        if key.lower() == target:
            return value
    return default


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: IO[bytes],
        code: int,
        msg: str,
        headers: http.client.HTTPMessage,
        newurl: str,
    ) -> urllib.request.Request | None:
        return None


def build_no_redirect_opener() -> urllib.request.OpenerDirector:
    """Build a urllib opener that refuses HTTP redirects."""
    return urllib.request.build_opener(_NoRedirect())


def is_timeout_error(exc: BaseException) -> bool:
    """Return True when ``exc`` represents a socket or urllib timeout."""
    if isinstance(exc, TimeoutError):
        return True
    if isinstance(exc, urllib.error.URLError) and isinstance(exc.reason, TimeoutError):
        return True
    return False


def transport_error(base_url: str, exc: BaseException) -> TransportError:
    """Map a network or timeout exception to ``TransportError``."""
    if is_timeout_error(exc):
        return TransportError(
            f"Timed out waiting for the Acclimate service at {base_url}. "
            "Check that the service is running and reachable from this machine.",
            base_url,
            code="transport.timeout",
        )
    return TransportError(
        f"Could not reach the Acclimate service at {base_url}. "
        "Check that the service is running and reachable from this machine.",
        base_url,
        code="transport.unreachable",
    )


def validate_base_url(base_url: str) -> str:
    """Validate and normalize the configured service base URL."""
    message = (
        "base_url and token are required; base_url must be an HTTP(S) URL "
        "without credentials, query or fragment"
    )
    if not isinstance(base_url, str) or not base_url:
        raise UsageError(message, "base_url")
    try:
        parsed = urllib.parse.urlsplit(base_url)
        _ = parsed.port
    except ValueError as e:
        raise UsageError(message, "base_url") from e
    if (
        parsed.scheme not in ("http", "https")
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
    ):
        raise UsageError(message, "base_url")
    return base_url.rstrip("/")


def encode_part(value: str) -> str:
    """URL-encode a single non-empty path segment after rejecting dot segments."""
    if not isinstance(value, str) or not value or value in (".", ".."):
        raise UsageError("path identifiers must be nonempty and not dot segments", "path")
    return urllib.parse.quote(value, safe="")


def build_query(**options: str | int | None) -> str:
    """Build a query string from non-None options in argument order, or ``""``."""
    query = urllib.parse.urlencode({k: v for k, v in options.items() if v is not None})
    return "?" + query if query else ""


def build_listing_query(cursor: str | None = None, limit: int = 50) -> str:
    """Build the standard ``limit`` + ``cursor`` pagination query string."""
    return build_query(limit=limit, cursor=cursor)


def send_urllib(
    opener: urllib.request.OpenerDirector,
    request: HttpRequest,
    *,
    raw: bool,
    max_payload_bytes: int,
    max_json_response_bytes: int,
) -> HttpResponse:
    """Send one ``HttpRequest`` via ``urllib`` with bounded response reads."""
    req = urllib.request.Request(
        request.url, data=request.body, headers=dict(request.headers), method=request.method
    )
    try:
        response = opener.open(req, timeout=request.timeout)
    except urllib.error.HTTPError as e:
        response = e
    with response:
        status = response.status
        limit = max_payload_bytes if raw and status < 300 else max_json_response_bytes
        content = response.read(limit + 1)
        return HttpResponse(status=status, headers=dict(response.headers.items()), body=content)


def build_request_headers(
    *,
    token: str,
    session_token: str | None,
    connection_id: str | None,
    has_body: bool,
    content_type: str,
    key: str | None,
    etag: str | None,
    auth: bool,
    delivery: bool,
) -> dict[str, str]:
    """Construct outbound HTTP headers for one request."""
    headers = {"Authorization": "Bearer " + token} if auth else {}
    if auth and session_token:
        headers["X-Acclimate-Session"] = session_token
    if has_body:
        headers["Content-Type"] = content_type
    if key is not None:
        headers["Idempotency-Key"] = key
    if etag:
        headers["If-None-Match"] = etag
    if delivery and connection_id is not None:
        headers["X-Acclimate-Connection-Id"] = connection_id
    return headers


def encode_request_body(body: Any, body_bytes: bytes | None) -> bytes | None:
    """Serialize a JSON body or return explicit raw request bytes."""
    if body_bytes is not None:
        return body_bytes
    if body is None:
        return None
    return json.dumps(
        body, ensure_ascii=False, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def parse_api_error(status: int, content: bytes, request_id: str) -> ApiError:
    """Parse an error JSON payload into ``ApiError`` with safe fallbacks."""
    try:
        error = json.loads(content).get("error", {})
    except (ValueError, AttributeError):
        error = {}
    if not isinstance(error, dict):
        error = {}
    return ApiError(
        status,
        error.get("code", "http_error"),
        error.get("message", f"HTTP {status}"),
        error.get("requestId", request_id),
        error.get("details"),
    )


def decode_response(
    response: HttpResponse,
    *,
    raw: bool,
    auth: bool,
    channel_resolution: bool,
    request_id: str,
) -> Any:
    """Decode a successful 2xx HTTP response according to request mode."""
    if raw:
        return response.body
    if not auth:
        try:
            return response.body.decode("utf-8")
        except UnicodeDecodeError as e:
            raise ApiError(
                response.status,
                "invalid_response",
                "Response body is not valid UTF-8 JSON",
                request_id,
            ) from e
    if response.status == 204:
        return None
    try:
        value = json.loads(response.body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as e:
        raise ApiError(
            response.status,
            "invalid_response",
            "Response body is not valid UTF-8 JSON",
            request_id,
        ) from e
    return (
        (value, _header(response.headers, "ETag"), False)
        if channel_resolution
        else value
    )


def parse_retry_after_ms(header: str | None) -> float:
    """Milliseconds a ``Retry-After`` header asks for: delta-seconds or an HTTP date, else 0."""
    if not isinstance(header, str) or not header:
        return 0.0
    trimmed = header.strip()
    try:
        if _RETRY_AFTER_SECONDS_RE.fullmatch(trimmed):
            return max(0.0, float(trimmed) * 1000)
        target = parsedate_to_datetime(trimmed)
        if target.tzinfo is None:
            target = target.replace(tzinfo=timezone.utc)
        return max(0.0, (target.timestamp() - _now()) * 1000)
    except (TypeError, ValueError, OverflowError):
        return 0.0


def retry_delay_seconds(attempt: int, retry_after: str | None, timeout: float) -> float:
    """Seconds to wait before resending after failed attempt ``attempt`` (0-based).

    The TypeScript client's backoff: 50 ms doubling per attempt, plus up to as much
    again in jitter, raised to ``Retry-After`` when that is longer, then capped at
    2 seconds and at the request timeout.
    """
    base = 50 * 2.0**attempt
    jitter = math.floor(_random() * base)
    delay_ms = min(
        max(base + jitter, parse_retry_after_ms(retry_after)),
        _MAX_RETRY_DELAY_MS,
        timeout * 1000,
    )
    return delay_ms / 1000


def execute_request(
    *,
    base_url: str,
    token: str,
    session_token: str | None,
    connection_id: str | None,
    timeout: float,
    retries: int,
    max_payload_bytes: int,
    max_json_response_bytes: int,
    transport: HttpTransport | None,
    send_urllib_fn: Callable[[HttpRequest, bool], HttpResponse],
    method: str,
    path: str,
    body: Any = None,
    key: str | None = None,
    raw: bool = False,
    etag: str | None = None,
    auth: bool = True,
    channel_resolution: bool = False,
    delivery: bool = False,
    body_bytes: bytes | None = None,
    content_type: str = "application/json",
    optional_key: bool = False,
) -> Any:
    """Validate, encode, execute with retries, and parse one HTTP request.

    Only a mutation sent with an idempotency key is resent, after a transport failure,
    HTTP 429 or HTTP 5xx, waiting ``retry_delay_seconds`` between attempts.
    """
    mutation = method != "GET"
    if mutation and not (optional_key and key is None) and (
        not isinstance(key, str) or not _IDEMPOTENCY_KEY_RE.fullmatch(key)
    ):
        raise UsageError(
            "mutations require a printable ASCII idempotency key (1..128 characters)", "key"
        )
    data = encode_request_body(body, body_bytes)
    headers = build_request_headers(
        token=token,
        session_token=session_token,
        connection_id=connection_id,
        has_body=data is not None,
        content_type=content_type,
        key=key,
        etag=etag,
        auth=auth,
        delivery=delivery,
    )
    max_attempts = retries if mutation and key else 0
    for attempt in range(max_attempts + 1):
        request = HttpRequest(
            method=method,
            url=base_url + path,
            headers=headers,
            body=data,
            timeout=timeout,
            max_response_bytes=max_payload_bytes if raw else max_json_response_bytes,
        )
        try:
            if transport is not None:
                try:
                    response = transport(request)
                except AcclimateError:
                    raise
                except Exception as e:
                    raise transport_error(base_url, e) from e
            else:
                response = send_urllib_fn(request, raw)
            status = response.status
            limit = max_payload_bytes if raw and status < 300 else max_json_response_bytes
            content = response.body
            if len(content) > limit:
                raise ApiError(
                    413,
                    "payload_too_large" if raw else "response_too_large",
                    "Response exceeds configured limit",
                )
            request_id = _header(response.headers, "X-Request-Id", "") or ""
            if status == 304:
                return None, _header(response.headers, "ETag"), True
            if not 200 <= status < 300:
                if (status == 429 or status >= 500) and attempt < max_attempts:
                    _sleep(
                        retry_delay_seconds(
                            attempt, _header(response.headers, "Retry-After"), timeout
                        )
                    )
                    continue
                raise parse_api_error(status, content, request_id)
            return decode_response(
                response,
                raw=raw,
                auth=auth,
                channel_resolution=channel_resolution,
                request_id=request_id,
            )
        except _TRANSPORT_EXCEPTIONS as e:
            if attempt == max_attempts:
                if isinstance(e, TransportError):
                    raise
                raise transport_error(base_url, e) from e
            _sleep(retry_delay_seconds(attempt, None, timeout))
    raise AssertionError("unreachable")
