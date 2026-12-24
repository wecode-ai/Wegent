# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Public query and index management rules over caller-provided execution."""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
from typing import Any, Literal, Mapping, Protocol, Sequence

from shared.knowledge_contracts import RetrievalScope, RuntimeRetrievalConfig

from .ranking import (
    dedupe_blocks,
    document_coverage_order,
    has_visible_content,
    validate_candidate_provenance,
)


class QueryAdapter(Protocol):
    """Supplies the query engine with its storage and embedding dependencies."""

    async def execute(self, **kwargs: Any) -> dict[str, Any]: ...


class IndexManagementAdapter(Protocol):
    """Supplies synchronous storage operations and chunk text extraction."""

    def delete_knowledge(
        self, *, knowledge_id: str, **kwargs: Any
    ) -> dict[str, Any]: ...

    def drop_knowledge_index(
        self, *, knowledge_id: str, **kwargs: Any
    ) -> dict[str, Any]: ...

    def get_all_chunks(
        self, *, knowledge_id: str, **kwargs: Any
    ) -> list[dict[str, Any]]: ...

    def extract_chunk_text(self, content: Any) -> str: ...


@dataclass(frozen=True)
class QueryTarget:
    """One authorized space and its caller-provided execution dependencies."""

    adapter: QueryAdapter
    knowledge_id: str
    retrieval_config: RuntimeRetrievalConfig | Mapping[str, Any]
    user_id: int | None = None
    document_ids: list[int] | None = None
    query_plan: dict[str, Any] | None = None


async def query_documents(
    targets: Sequence[QueryTarget],
    *,
    query: str,
    metadata_condition: dict[str, Any] | None = None,
    max_results: int | None = None,
    deduplicate_by_document: bool = False,
) -> dict[str, Any]:
    """Query authorized spaces, then rank and limit their combined references.

    None is reserved for a caller-authorized whole space. An empty document
    list never enters any engine. Total counts candidates before deduplication
    and the result limit. Document diversity retains the highest-ranked chunk
    per known document within each space; unknown references remain separate.
    """
    if max_results is not None and max_results < 1:
        raise ValueError("max_results must be positive")
    if not isinstance(deduplicate_by_document, bool):
        raise TypeError("deduplicate_by_document must be a boolean")
    records: list[dict[str, Any]] = []
    for target in targets:
        if target.document_ids == []:
            continue
        scope = (
            RetrievalScope(document_ids=target.document_ids)
            if target.document_ids is not None
            else None
        )
        result = await target.adapter.execute(
            knowledge_id=target.knowledge_id,
            query=query,
            retrieval_config=(
                _document_candidate_config(target.retrieval_config, max_results)
                if deduplicate_by_document and max_results is not None
                else target.retrieval_config
            ),
            scope=scope,
            query_plan=target.query_plan,
            metadata_condition=metadata_condition,
            user_id=target.user_id,
        )
        records.extend(
            _query_records(
                result,
                target.knowledge_id,
                normalize_document_ids=deduplicate_by_document,
            )
        )
    records.sort(key=lambda record: record.get("score") or 0, reverse=True)
    total = len(records)
    if deduplicate_by_document:
        records = _distinct_document_records(records)
    limited = records if max_results is None else records[:max_results]
    return {
        "records": limited,
        "total": total,
        "total_estimated_tokens": sum(
            len(record.get("content", "")) // 4 for record in limited
        ),
    }


async def query_candidates(
    targets: Sequence[QueryTarget],
    *,
    query: str,
    windows: Mapping[str, int],
    metadata_condition: dict[str, Any] | None = None,
    max_results: int | None = None,
    deduplicate_by_document: bool = False,
) -> dict[str, Any]:
    """Query every authorized space with an explicit per-library candidate window.

    Everything except the widened ``top_k`` stays exactly as configured for the
    library. Each library returns its local order, including an explicit zero
    receipt for empty scopes or empty results, so the caller can place all
    libraries under one shared budget without rebuilding its own ranking rules.
    """
    if max_results is not None and max_results < 1:
        raise ValueError("max_results must be positive")
    if not isinstance(deduplicate_by_document, bool):
        raise TypeError("deduplicate_by_document must be a boolean")
    if len(windows) != len(targets) or set(map(str, windows)) != {
        target.knowledge_id for target in targets
    }:
        raise ValueError("Candidate windows must match query targets")

    local_records: dict[str, list[dict[str, Any]]] = {}
    totals: dict[str, int] = {}
    overflow: dict[str, deque[dict[str, Any]]] = {}
    for target in targets:
        window = windows[target.knowledge_id]
        if not 1 <= window <= 200:
            raise ValueError("Candidate window is out of range")
        if target.document_ids == []:
            local_records[target.knowledge_id] = []
            totals[target.knowledge_id] = 0
            continue
        scope = (
            RetrievalScope(document_ids=target.document_ids)
            if target.document_ids is not None
            else None
        )
        result = await target.adapter.execute(
            knowledge_id=target.knowledge_id,
            query=query,
            retrieval_config=_candidate_retrieval_config(
                target.retrieval_config,
                window,
                max_results=max_results,
                deduplicate_by_document=deduplicate_by_document,
            ),
            scope=scope,
            query_plan=target.query_plan,
            metadata_condition=metadata_condition,
            user_id=target.user_id,
        )
        raw_records = result.get("records")
        if not isinstance(raw_records, list):
            raise ValueError("Invalid candidate engine response")
        local = _validated_candidate_records(
            raw_records,
            target.knowledge_id,
            target.document_ids,
        )
        local = [record for record in local if has_visible_content(record)]
        if deduplicate_by_document:
            local = list(document_coverage_order(local))
        else:
            local = list(dedupe_blocks(local))
        engine_total = result.get("total", len(raw_records))
        if type(engine_total) is not int or engine_total < min(len(local), window):
            engine_total = max(len(local), 0)
        totals[target.knowledge_id] = engine_total
        local_records[target.knowledge_id] = local[:window]
        if deduplicate_by_document and len(local) > window:
            overflow[target.knowledge_id] = deque(local[window:])
    capacity_left = sum(windows.values()) - sum(
        len(items) for items in local_records.values()
    )
    active = deque(key for key in local_records if overflow.get(key))
    while capacity_left > 0 and active:
        key = active.popleft()
        queue = overflow[key]
        local_records[key].append(queue.popleft())
        capacity_left -= 1
        if queue:
            active.append(key)
    records: list[dict[str, Any]] = []
    groups: list[dict[str, Any]] = []
    for target in targets:
        items = local_records[target.knowledge_id]
        records.extend(items)
        groups.append(
            {
                "knowledge_base_id": int(target.knowledge_id),
                "count": len(items),
                "total": totals[target.knowledge_id],
            }
        )
    return {
        "records": records,
        "groups": groups,
        "total": len(records),
        "total_estimated_tokens": sum(
            len(record.get("content", "")) // 4 for record in records
        ),
    }


def _candidate_retrieval_config(
    config: RuntimeRetrievalConfig | Mapping[str, Any],
    window: int,
    *,
    max_results: int | None,
    deduplicate_by_document: bool,
) -> RuntimeRetrievalConfig | Mapping[str, Any]:
    """Widen only top_k while keeping every configured retrieval parameter."""
    current_top_k = (
        config.top_k
        if isinstance(config, RuntimeRetrievalConfig)
        else config.get("top_k") or RuntimeRetrievalConfig().top_k
    )
    top_k = max(current_top_k, window)
    if deduplicate_by_document and max_results is not None:
        top_k = max(top_k, min(max_results * 4, 200))
    if isinstance(config, RuntimeRetrievalConfig):
        return config.model_copy(update={"top_k": top_k})
    return {**config, "top_k": top_k}


def _validated_candidate_records(
    raw_records: Sequence[Mapping[str, Any]],
    knowledge_id: str,
    document_ids: list[int] | None,
) -> list[dict[str, Any]]:
    """Project records and reject any source outside the requested space."""
    allowed = set(document_ids) if document_ids is not None else None
    projected: list[dict[str, Any]] = []
    for raw in raw_records:
        if not isinstance(raw, Mapping):
            raise ValueError("Invalid candidate record")
        document_id = _normalized_document_id(raw)
        if not validate_candidate_provenance(raw, knowledge_id, document_id, allowed):
            raise ValueError("Invalid candidate provenance")
        projected.append(
            {**raw, "knowledge_id": knowledge_id, "document_id": document_id}
        )
    return projected


def _document_candidate_config(
    config: RuntimeRetrievalConfig | Mapping[str, Any], max_results: int
) -> RuntimeRetrievalConfig | Mapping[str, Any]:
    """Expand the candidate window without lowering an existing retrieval limit."""
    current_top_k = (
        config.top_k
        if isinstance(config, RuntimeRetrievalConfig)
        else config.get("top_k") or RuntimeRetrievalConfig().top_k
    )
    top_k = max(current_top_k, min(max_results * 4, 200))
    if isinstance(config, RuntimeRetrievalConfig):
        return config.model_copy(update={"top_k": top_k})
    return {**config, "top_k": top_k}


def _distinct_document_records(
    records: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Keep the first ranked reference for each known document in each space."""
    seen: set[tuple[str, int]] = set()
    distinct = []
    for record in records:
        document_id = record["document_id"]
        if document_id is not None:
            key = (record["knowledge_id"], document_id)
            if key in seen:
                continue
            seen.add(key)
        distinct.append(record)
    return distinct


def _query_records(
    result: Mapping[str, Any],
    knowledge_id: str,
    *,
    normalize_document_ids: bool = False,
) -> list[dict[str, Any]]:
    records = []
    for record in result.get("records", []):
        document_id = None
        if normalize_document_ids:
            document_id = _normalized_document_id(record)
        else:
            reference = (record.get("metadata") or {}).get("doc_ref")
            if isinstance(reference, str):
                try:
                    document_id = int(reference.removeprefix("doc_"))
                except ValueError:
                    pass
        records.append(
            {**record, "knowledge_id": knowledge_id, "document_id": document_id}
        )
    return records


def _normalized_document_id(record: Mapping[str, Any]) -> int | None:
    """Read positive document IDs from direct fields and storage references."""
    metadata = record.get("metadata")
    if not isinstance(metadata, Mapping):
        metadata = {}
    for value in (
        record.get("document_id"),
        metadata.get("document_id"),
        record.get("doc_ref"),
        metadata.get("doc_ref"),
    ):
        if type(value) is int and value > 0:
            return value
        if isinstance(value, str):
            normalized = value.removeprefix("doc_")
            if normalized.isdigit():
                try:
                    parsed = int(normalized)
                except ValueError:
                    continue
                if parsed > 0:
                    return parsed
    return None


async def manage_index(
    adapter: IndexManagementAdapter,
    *,
    operation: Literal["purge", "drop", "list_chunks"],
    knowledge_id: str,
    user_id: int | None = None,
    max_chunks: int = 10000,
    metadata_condition: dict[str, Any] | None = None,
    scope: RetrievalScope | None = None,
) -> dict[str, Any]:
    """Manage one authorized index and normalize its public chunk records."""
    if operation == "purge":
        return await asyncio.to_thread(
            adapter.delete_knowledge, knowledge_id=knowledge_id, user_id=user_id
        )
    if operation == "drop":
        return await asyncio.to_thread(
            adapter.drop_knowledge_index, knowledge_id=knowledge_id, user_id=user_id
        )
    if operation != "list_chunks":
        raise ValueError(f"Unsupported index operation: {operation}")
    if not 1 <= max_chunks <= 10000:
        raise ValueError("max_chunks must be between 1 and 10000")
    chunks = await asyncio.to_thread(
        adapter.get_all_chunks,
        knowledge_id=knowledge_id,
        max_chunks=max_chunks,
        metadata_condition=metadata_condition,
        user_id=user_id,
        scope=scope,
    )
    records = [
        {
            "content": adapter.extract_chunk_text(chunk.get("content", "")),
            "title": chunk.get("title", ""),
            "chunk_id": chunk.get("chunk_id"),
            "doc_ref": chunk.get("doc_ref"),
            "metadata": chunk.get("metadata"),
        }
        for chunk in chunks
    ]
    return {"chunks": records, "total": len(records)}
