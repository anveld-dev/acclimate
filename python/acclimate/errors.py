"""Shared base classes for every error the SDK raises on purpose.

Catch ``AcclimateError`` to handle any SDK failure, then narrow on ``code``.
"""
from __future__ import annotations

from typing import Any, Literal


class AcclimateError(Exception):
    """Base class for SDK errors. ``code`` is a stable, documented string."""

    code: str

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


UsageErrorCode = Literal["usage.invalid_argument"]


class UsageError(AcclimateError, ValueError):
    """The caller passed an invalid argument. A bug in the calling code, never an outage.

    It subclasses ``ValueError`` so existing ``except ValueError`` handlers keep working.
    """

    code: UsageErrorCode

    def __init__(self, message: str, field: str | None = None):
        super().__init__("usage.invalid_argument", message)
        self.field = field


class ApiError(AcclimateError):
    """An HTTP error response from the service.

    ``status`` is the HTTP status, ``code`` the stable error code, ``request_id``
    the service request ID for support, and ``details`` optional structured data.
    """

    status: int
    request_id: str
    details: Any

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        request_id: str = "",
        details: Any = None,
    ):
        super().__init__(code, message)
        self.status = status
        self.request_id = request_id
        self.details = details


TransportErrorCode = Literal["transport.unreachable", "transport.timeout"]


class TransportError(AcclimateError):
    """The SDK could not reach the service. Only this error means "outage".

    An explicitly configured offline policy may apply.
    """

    code: TransportErrorCode
    service_url: str | None

    def __init__(
        self,
        message: str = "HTTP transport failed",
        service_url: str | None = None,
        *,
        code: TransportErrorCode = "transport.unreachable",
    ):
        super().__init__(code, message)
        self.service_url = service_url


__all__ = [
    "AcclimateError",
    "ApiError",
    "TransportError",
    "TransportErrorCode",
    "UsageError",
    "UsageErrorCode",
]
