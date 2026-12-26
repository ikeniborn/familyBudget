"""Shared JSON serialization for API responses, Redis and cache keys."""

from __future__ import annotations

import json
from collections.abc import Callable
from datetime import date, datetime, time
from decimal import Decimal
from typing import Any
from uuid import UUID

from starlette.responses import Response

# Type alias for JSON serializer function
JsonSerializer = Callable[[Any], Any]


def default_serializer(obj: Any) -> Any:
    """
    Default serializer for non-standard JSON types.

    Handles:
    - Decimal -> float (preserves precision for display)
    - datetime/date/time -> ISO 8601 string
    - UUID -> string
    - Pydantic models -> dict via model_dump
    - Objects with __dict__ -> dict

    Args:
        obj: Object to serialize

    Returns:
        JSON-serializable representation

    Raises:
        TypeError: If object type is not supported
    """
    # Decimal -> float (for JSON compatibility)
    if isinstance(obj, Decimal):
        return float(obj)

    # Datetime types -> ISO 8601
    if isinstance(obj, datetime):
        return obj.isoformat()
    if isinstance(obj, date):
        return obj.isoformat()
    if isinstance(obj, time):
        return obj.isoformat()

    # UUID -> string
    if isinstance(obj, UUID):
        return str(obj)

    # Pydantic v2 models
    if hasattr(obj, "model_dump"):
        return obj.model_dump(mode="json")

    # Generic objects with __dict__
    if hasattr(obj, "__dict__"):
        return obj.__dict__

    # Set -> list (common edge case)
    if isinstance(obj, (set, frozenset)):
        return list(obj)

    raise TypeError(
        f"Object of type {type(obj).__name__} is not JSON serializable. "
        f"Value: {repr(obj)[:100]}"
    )


def dumps(
    obj: Any,
    *,
    default: JsonSerializer | None = None,
    sort_keys: bool = False,
    indent: bool = False,
) -> str:
    """
    Serialize object to JSON string.

    Args:
        obj: Object to serialize
        default: Custom serializer function (optional, uses default_serializer by default)
        sort_keys: Sort dictionary keys (useful for cache hashing)
        indent: Pretty-print with indentation

    Returns:
        JSON string

    Raises:
        TypeError: If object cannot be serialized
    """
    return json.dumps(
        obj,
        default=default if default is not None else default_serializer,
        sort_keys=sort_keys,
        indent=2 if indent else None,
        separators=None if indent else (",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )


def _reject_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON: {value}")


def loads(data: str | bytes) -> Any:
    """Parse UTF-8 JSON and report invalid input as ValueError."""
    try:
        if isinstance(data, bytes):
            data = data.decode("utf-8")
        return json.loads(data, parse_constant=_reject_constant)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ValueError(f"Invalid JSON: {exc}") from exc


def is_orjson_available() -> bool:
    """Keep the original capability query for callers of backend.app.core."""
    return False


def dumps_for_cache(obj: Any, *, default: JsonSerializer | None = None) -> str:
    """
    Serialize object to deterministic JSON string for caching.

    Uses sort_keys=True for consistent output regardless of dict ordering.
    Useful for cache key generation and content hashing.

    Args:
        obj: Object to serialize
        default: Custom serializer function (optional)

    Returns:
        Deterministic JSON string
    """
    return dumps(obj, default=default, sort_keys=True, indent=False)


def dumps_pretty(obj: Any, *, default: JsonSerializer | None = None) -> str:
    """
    Serialize object to pretty-printed JSON string.

    Useful for debugging and logging.

    Args:
        obj: Object to serialize
        default: Custom serializer function (optional)

    Returns:
        Pretty-printed JSON string with 2-space indentation
    """
    return dumps(obj, default=default, sort_keys=False, indent=True)


class ORJSONResponse(Response):
    """Preserve the response class used by existing routes and middleware."""

    media_type = "application/json"

    def render(self, content: Any) -> bytes:
        return dumps(content).encode("utf-8")
