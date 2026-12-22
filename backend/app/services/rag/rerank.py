# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Generic HTTP rerank client with bounded scheduling and strict payload checks."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import math
import time
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Mapping, Sequence
from urllib.parse import urlsplit
from weakref import WeakKeyDictionary

import httpx

from app.core.config import settings
from shared.knowledge_contracts.search_hints import MAX_SEARCH_QUERY_LENGTH
from shared.utils.crypto import decrypt_api_key
from shared.utils.model_category import resolve_model_category

logger = logging.getLogger(__name__)


class RerankError(RuntimeError):
    """The model call failed and must fall back without retrying."""


class RerankSkipped(RerankError):
    """The request cannot be sent safely or completely."""


class RerankTargetNotAllowed(RerankSkipped):
    """The target origin is outside the deployment's trusted self-hosted scope."""


class RerankAccessDenied(ValueError):
    """Read or document access changed; terminate instead of falling back."""

    def __init__(self, detail: str = "Access denied", status_code: int = 403) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


class RerankModelUnavailable(RerankError):
    """Only the model eligibility changed while read access stayed valid."""


@dataclass(frozen=True)
class RerankEndpoint:
    """Resolved, admin-approved rerank target."""

    url: str
    model: str
    headers: dict[str, str] = field(repr=False)
    capacity: int
    timeout: float
    max_request_bytes: int
    max_response_bytes: int
    max_document_chars: int
    resource_id: int | None = None
    fingerprint: str = ""


def _positive_int(value: Any, default: int) -> int:
    if type(value) is int and value > 0:
        return value
    return default


def _origin_key(parsed: Any) -> tuple[str, str, int]:
    scheme = parsed.scheme.lower()
    hostname = (parsed.hostname or "").lower()
    try:
        hostname = str(ipaddress.ip_address(hostname))
    except ValueError:
        try:
            hostname = hostname.encode("idna").decode("ascii").lower()
        except UnicodeError as exc:
            raise ValueError("Invalid rerank endpoint host") from exc
    port = parsed.port
    if port is None:
        port = 443 if scheme == "https" else 80
    return scheme, hostname, port


def _validate_url(value: Any) -> tuple[str, tuple[str, str, int]]:
    if not isinstance(value, str) or not value or value != value.strip():
        raise RerankSkipped("Invalid rerank endpoint")
    if any(char in value for char in ("\r", "\n", "\t", " ", "{", "}", "\\")):
        raise RerankSkipped("Invalid rerank endpoint")
    parsed = urlsplit(value)
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.hostname
        or parsed.username is not None
        or parsed.password is not None
        or parsed.query
        or parsed.fragment
    ):
        raise RerankSkipped("Invalid rerank endpoint")
    try:
        origin = _origin_key(parsed)
    except ValueError as exc:
        raise RerankSkipped("Invalid rerank endpoint") from exc
    return value.rstrip("/") + "/rerank", origin


def allowed_rerank_origins() -> set[tuple[str, str, int]]:
    """Parse the deployment's explicit self-hosted target scope.

    Only exact origins are accepted. A malformed entry is ignored so a
    deployment typo cannot silently widen the trusted scope.
    """
    origins: set[tuple[str, str, int]] = set()
    for raw in settings.KNOWLEDGE_RERANK_ALLOWED_TARGETS or []:
        if not isinstance(raw, str):
            continue
        value = raw.strip()
        if not value or any(char in value for char in ("\r", "\n", "\t", " ")):
            continue
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.hostname
            or parsed.username is not None
            or parsed.password is not None
            or parsed.path not in {"", "/"}
            or parsed.query
            or parsed.fragment
        ):
            continue
        try:
            origins.add(_origin_key(parsed))
        except ValueError:
            continue
    return origins


def _authorization_headers(env: Mapping[str, Any]) -> dict[str, str]:
    raw_key = env.get("api_key")
    if not isinstance(raw_key, str) or not raw_key.strip():
        return {}
    if raw_key.strip().upper() == "EMPTY":
        return {}
    key = decrypt_api_key(raw_key)
    if not key or any(char in key for char in "\r\n"):
        raise RerankSkipped("Invalid rerank credential")
    if key.strip().upper() == "EMPTY":
        return {}
    return {"Authorization": f"Bearer {key}"}


def build_rerank_endpoint(
    spec: Mapping[str, Any],
    *,
    resource_id: int | None = None,
    fingerprint: str = "",
) -> RerankEndpoint:
    """Validate one public rerank model resource and build its endpoint.

    Only the single generic HTTP protocol is accepted. Custom headers and user
    supplied destinations are never consulted; redirects are disabled by the
    shared client.
    """
    if not isinstance(spec, Mapping) or resolve_model_category(spec) != "rerank":
        raise RerankSkipped("Not a rerank model")
    model_config = spec.get("modelConfig")
    env = model_config.get("env") if isinstance(model_config, Mapping) else None
    if not isinstance(env, Mapping):
        raise RerankSkipped("Missing rerank endpoint config")
    model = env.get("model_id")
    if (
        not isinstance(model, str)
        or not model.strip()
        or any(char in model for char in "\r\n\t")
    ):
        raise RerankSkipped("Invalid rerank model id")
    url, origin = _validate_url(env.get("base_url"))
    if origin not in allowed_rerank_origins():
        raise RerankTargetNotAllowed(
            "Rerank endpoint is outside the deployment self-hosted target scope"
        )
    options = spec.get("rerankConfig")
    options = options if isinstance(options, Mapping) else {}
    top_n = options.get("top_n")
    capacity = min(100, _positive_int(options.get("max_documents"), 100))
    if type(top_n) is int and top_n > 0:
        capacity = min(capacity, top_n)
    max_bytes = min(
        settings.KNOWLEDGE_RERANK_MAX_REQUEST_BYTES,
        _positive_int(options.get("max_request_bytes"), 256 * 1024),
    )
    return RerankEndpoint(
        url=url,
        model=model.strip(),
        headers=_authorization_headers(env),
        capacity=capacity,
        timeout=min(
            settings.KNOWLEDGE_RERANK_MODEL_TIMEOUT_SECONDS,
            settings.KNOWLEDGE_RERANK_TOTAL_TIMEOUT_SECONDS,
        ),
        max_request_bytes=max_bytes,
        max_response_bytes=settings.KNOWLEDGE_RERANK_MAX_RESPONSE_BYTES,
        max_document_chars=settings.KNOWLEDGE_RERANK_MAX_DOCUMENT_CHARS,
        resource_id=resource_id,
        fingerprint=fingerprint,
    )


def validate_rank_input(query: str) -> bool:
    """Reject blank or oversized queries before any external request."""
    return (
        isinstance(query, str)
        and bool(query.strip())
        and len(query) <= MAX_SEARCH_QUERY_LENGTH
    )


@dataclass
class _LoopResources:
    model_client: httpx.AsyncClient | None = None
    runtime_client: httpx.AsyncClient | None = None
    semaphore: asyncio.Semaphore | None = None
    limit: int = 0


_resources: WeakKeyDictionary[asyncio.AbstractEventLoop, _LoopResources] = (
    WeakKeyDictionary()
)


def _resources_for_loop() -> _LoopResources:
    loop = asyncio.get_running_loop()
    owned = _resources.get(loop)
    if owned is None:
        owned = _LoopResources()
        _resources[loop] = owned
    return owned


def _new_client(limit: int) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        trust_env=False,
        follow_redirects=False,
        limits=httpx.Limits(
            max_connections=limit, max_keepalive_connections=min(20, limit)
        ),
    )


def rerank_model_client() -> httpx.AsyncClient:
    """Return the rerank-only connection pool for the current event loop."""
    owned = _resources_for_loop()
    if owned.model_client is None:
        limit = max(2, settings.KNOWLEDGE_RERANK_MAX_CONCURRENCY * 2)
        owned.model_client = _new_client(limit)
    return owned.model_client


def rerank_runtime_client() -> httpx.AsyncClient:
    """Return the candidate-runtime connection pool, isolated from the model."""
    owned = _resources_for_loop()
    if owned.runtime_client is None:
        owned.runtime_client = _new_client(64)
    return owned.runtime_client


async def close_rerank_clients() -> None:
    """Close both isolated pools for the current event loop."""
    owned = _resources.pop(asyncio.get_running_loop(), None)
    if owned is None:
        return
    try:
        if owned.model_client is not None:
            await owned.model_client.aclose()
    finally:
        if owned.runtime_client is not None:
            await owned.runtime_client.aclose()


def _slot_semaphore() -> asyncio.Semaphore:
    owned = _resources_for_loop()
    limit = max(1, settings.KNOWLEDGE_RERANK_MAX_CONCURRENCY)
    if owned.semaphore is None or owned.limit != limit:
        owned.semaphore = asyncio.Semaphore(limit)
        owned.limit = limit
    return owned.semaphore


async def _acquire_slot(deadline: float) -> bool:
    """Acquire an immediate slot; when full, caller keeps the fair candidates."""
    if deadline - time.monotonic() <= 0:
        return False
    semaphore = _slot_semaphore()
    if semaphore.locked():
        return False
    await semaphore.acquire()
    return True


def _release_slot() -> None:
    owned = _resources.get(asyncio.get_running_loop())
    if owned and owned.semaphore:
        owned.semaphore.release()


def _json_string(value: str) -> bytes:
    return json.encoder.encode_basestring(value).encode("utf-8")


def _encoded_length(text: str) -> int:
    return len(_json_string(text))


def _visible_prefix_end(text: str) -> int:
    stripped = len(text) - len(text.lstrip())
    return min(len(text), stripped + 1) if stripped < len(text) else 0


def _fragment_within(text: str, max_bytes: int) -> bytes:
    """Return the longest encoded Unicode prefix of text within max_bytes."""
    encoded = _json_string(text)
    if len(encoded) <= max_bytes:
        return encoded
    low, high = 0, len(text)
    while low < high:
        mid = (low + high + 1) // 2
        if _encoded_length(text[:mid]) <= max_bytes:
            low = mid
        else:
            high = mid - 1
    return _json_string(text[:low])


def _select_model_documents(
    endpoint: RerankEndpoint, query: str, pool: Sequence[Mapping[str, Any]]
) -> list[int]:
    """Choose fair-order pool positions that can carry visible encoded content."""
    prefix = (
        b'{"model":'
        + _json_string(endpoint.model)
        + b',"query":'
        + _json_string(query)
        + b',"documents":['
    )
    suffix = b'],"return_documents":false}'
    available = endpoint.max_request_bytes - len(prefix) - len(suffix)
    if available < 8:
        raise RerankSkipped("Insufficient request budget")
    eligible: list[tuple[int, str, int]] = []
    for index, record in enumerate(pool):
        content = record.get("content")
        if not isinstance(content, str) or not content.strip():
            continue
        text = content[: endpoint.max_document_chars]
        visible_end = _visible_prefix_end(text)
        if visible_end == 0:
            continue
        minimum = _encoded_length(text[:visible_end])
        if minimum <= available:
            eligible.append((index, text, minimum))
    while len(eligible) > 2:
        cost = sum(item[2] for item in eligible) + len(eligible) - 1
        if cost <= available:
            break
        eligible.remove(max(eligible, key=lambda item: item[2]))
    if len(eligible) < 2:
        raise RerankSkipped("Fewer than two eligible documents")
    if sum(item[2] for item in eligible) + len(eligible) - 1 > available:
        raise RerankSkipped("Insufficient encoded document budget")
    return [item[0] for item in eligible]


def encode_rerank_body(
    endpoint: RerankEndpoint, query: str, pool: Sequence[Mapping[str, Any]]
) -> tuple[bytes, list[int]]:
    """Encode the generic request body within the actual UTF-8 byte budget."""
    indexes = _select_model_documents(endpoint, query, pool)
    texts = [
        str(pool[index]["content"])[: endpoint.max_document_chars] for index in indexes
    ]
    minima = [_encoded_length(text[: _visible_prefix_end(text)]) for text in texts]
    prefix = (
        b'{"model":'
        + _json_string(endpoint.model)
        + b',"query":'
        + _json_string(query)
        + b',"documents":['
    )
    suffix = b'],"return_documents":false}'
    available = endpoint.max_request_bytes - len(prefix) - len(suffix)
    extra = available - sum(minima) - (len(texts) - 1)
    fragments: list[bytes] = []
    remaining_extra = extra
    for position, (text, minimum) in enumerate(zip(texts, minima)):
        share = remaining_extra // (len(texts) - position)
        fragment = _fragment_within(text, minimum + share)
        fragments.append(fragment)
        remaining_extra -= len(fragment) - minimum
    body = prefix + b",".join(fragments) + suffix
    if len(body) > endpoint.max_request_bytes:
        raise RerankSkipped("Encoded request exceeds budget")
    return body, indexes


def parse_rerank_permutation(payload: Any, expected_count: int) -> list[int]:
    """Validate a complete, unique model permutation before applying it."""
    if not isinstance(payload, Mapping):
        raise RerankError("Invalid rerank response")
    results = payload.get("results")
    if not isinstance(results, list) or len(results) != expected_count:
        raise RerankError("Incomplete rerank response")
    scores: dict[int, float] = {}
    for result in results:
        if not isinstance(result, Mapping):
            raise RerankError("Invalid rerank result")
        index = result.get("index")
        score = result.get("relevance_score")
        if (
            type(index) is not int
            or not 0 <= index < expected_count
            or index in scores
            or type(score) not in (int, float)
            or not math.isfinite(score)
        ):
            raise RerankError("Invalid rerank result")
        scores[index] = float(score)
    return sorted(scores, key=lambda index: (-scores[index], index))


async def _read_response(response: httpx.Response, max_bytes: int) -> Any:
    data = bytearray()
    async for chunk in response.aiter_bytes(chunk_size=8192):
        data.extend(chunk)
        if len(data) > max_bytes:
            raise RerankError("Rerank response exceeds budget")
    return json.loads(bytes(data))


async def _post_model(endpoint: RerankEndpoint, body: bytes, deadline: float) -> Any:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RerankError("Rerank deadline exceeded")
    timeout_seconds = min(endpoint.timeout, remaining)
    timeout = httpx.Timeout(timeout_seconds, connect=min(0.3, timeout_seconds))
    headers = {**endpoint.headers, "Content-Type": "application/json"}
    async with rerank_model_client().stream(
        "POST",
        endpoint.url,
        content=body,
        headers=headers,
        timeout=timeout,
    ) as response:
        if response.is_error or response.is_redirect:
            raise RerankError("Rerank endpoint rejected request")
        payload = await asyncio.wait_for(
            _read_response(response, endpoint.max_response_bytes), timeout_seconds
        )
    return payload


async def order_with_model(
    endpoint: RerankEndpoint,
    query: str,
    pool: list[Mapping[str, Any]],
    send: int,
    deadline: float,
    *,
    verify: Callable[[], Awaitable[None]] | None = None,
) -> list[Mapping[str, Any]] | None:
    """Return model-ordered records, or None for the same-batch fair fallback."""
    if len(pool) < 2 or send < 2:
        return None
    if not validate_rank_input(query):
        return None
    selected_pool = pool[:send]
    try:
        body, model_indexes = encode_rerank_body(endpoint, query, selected_pool)
    except RerankSkipped:
        logger.info("knowledge rerank skipped: payload budget")
        return None
    if len(model_indexes) < 2:
        return None
    acquired = False
    started = time.monotonic()
    status = "fallback"
    try:
        acquired = await _acquire_slot(deadline)
        if not acquired:
            status = "busy"
            return None
        if verify is not None:
            await verify()
        if time.monotonic() >= deadline:
            status = "deadline"
            return None
        remaining = max(0.0, deadline - time.monotonic())
        timeout_seconds = min(endpoint.timeout, remaining)
        payload = await asyncio.wait_for(
            _post_model(endpoint, body, deadline), timeout_seconds
        )
        permutation = parse_rerank_permutation(payload, len(model_indexes))
        ordered = [pool[model_indexes[position]] for position in permutation]
        selected = set(model_indexes)
        ordered.extend(
            record for index, record in enumerate(pool) if index not in selected
        )
        status = "success"
        return ordered
    except (RerankAccessDenied, RerankModelUnavailable):
        raise
    except Exception as exc:  # model failures never retry
        status = type(exc).__name__
        return None
    finally:
        if acquired:
            _release_slot()
        logger.info(
            "knowledge rerank status=%s pool=%d window=%d bytes=%d elapsed_ms=%.1f",
            status,
            len(pool),
            len(model_indexes),
            len(body),
            (time.monotonic() - started) * 1000,
        )
