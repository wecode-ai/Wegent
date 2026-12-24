# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Candidate ordering and provenance helpers shared by retrieval ranking."""

from __future__ import annotations

from collections import deque
from typing import Any, Iterable, Mapping, Sequence

RERANK_ORDER_KEY = "rerank_rank"


def _library_id(record: Mapping[str, Any]) -> str:
    value = record.get("knowledge_base_id", record.get("knowledge_id"))
    return "" if value is None else str(value)


def block_identity(record: Mapping[str, Any]) -> tuple[Any, ...]:
    """Identify one chunk within its library without merging distinct blocks."""
    metadata = record.get("metadata")
    metadata = metadata if isinstance(metadata, Mapping) else {}
    document_id = record.get("document_id")
    library = _library_id(record)
    for field in ("chunk_id", "chunk_index", "node_id"):
        value = metadata.get(field)
        if value is not None and value != "":
            return (library, document_id, field, str(value))
    return (library, document_id, "content", record.get("content", ""))


def has_visible_content(record: Mapping[str, Any]) -> bool:
    content = record.get("content")
    return isinstance(content, str) and bool(content.strip())


def _matches_library(record: Mapping[str, Any], knowledge_base_id: str) -> bool:
    for key in ("knowledge_id", "knowledge_base_id", "source_kb_id"):
        if key in record and str(record[key]) != knowledge_base_id:
            return False
    return True


def _matches_document(record: Mapping[str, Any], document_id: int) -> bool:
    for key in ("document_id", "doc_ref", "source_document_id"):
        if key not in record:
            continue
        value = record[key]
        if type(value) is int:
            if value != document_id:
                return False
            continue
        if str(value).removeprefix("doc_") != str(document_id):
            return False
    return True


def validate_candidate_provenance(
    record: Mapping[str, Any],
    knowledge_base_id: str,
    document_id: int | None,
    allowed_document_ids: set[int] | None = None,
) -> bool:
    """Check that a chunk's direct and nested provenance aliases agree."""
    metadata = record.get("metadata")
    if not isinstance(metadata, Mapping) or metadata.get("entry_refs"):
        return False
    if document_id is None or type(document_id) is not int or document_id <= 0:
        return False
    if allowed_document_ids is not None and document_id not in allowed_document_ids:
        return False
    if not _matches_library(record, knowledge_base_id) or not _matches_document(
        record, document_id
    ):
        return False
    if not _matches_library(metadata, knowledge_base_id) or not _matches_document(
        metadata, document_id
    ):
        return False
    has_document_reference = any(
        key in container
        for container in (record, metadata)
        for key in ("document_id", "doc_ref", "source_document_id")
    )
    return has_document_reference


def dedupe_blocks(records: Iterable[Mapping[str, Any]]) -> list[Mapping[str, Any]]:
    """Keep the first occurrence of each storage block in input order."""
    seen: set[tuple[Any, ...]] = set()
    result: list[Mapping[str, Any]] = []
    for record in records:
        identity = block_identity(record)
        if identity in seen:
            continue
        seen.add(identity)
        result.append(record)
    return result


def document_coverage_order(
    records: Iterable[Mapping[str, Any]],
) -> list[Mapping[str, Any]]:
    """Put the first block of each document first, then keep other blocks."""
    first_by_document: list[Mapping[str, Any]] = []
    remaining: list[Mapping[str, Any]] = []
    seen_documents: set[tuple[Any, Any]] = set()
    for record in dedupe_blocks(records):
        key = (_library_id(record), record.get("document_id"))
        if record.get("document_id") is None or key not in seen_documents:
            seen_documents.add(key)
            first_by_document.append(record)
        else:
            remaining.append(record)
    return [*first_by_document, *remaining]


def interleave_by_library(
    records_by_library: Mapping[Any, Sequence[Mapping[str, Any]]],
    library_order: Sequence[Any],
) -> list[Mapping[str, Any]]:
    """Rotate through non-empty libraries so short pools release their turns."""
    queues: dict[Any, deque[Mapping[str, Any]]] = {
        library: deque(records_by_library.get(library, ())) for library in library_order
    }
    active = deque(queue for queue in queues.values() if queue)
    ordered: list[Mapping[str, Any]] = []
    while active:
        queue = active.popleft()
        ordered.append(queue.popleft())
        if queue:
            active.append(queue)
    return ordered


def select_final_records(
    ordered: Iterable[Mapping[str, Any]],
    *,
    limit: int,
    deduplicate_by_document: bool,
    quotas: Mapping[Any, int] | None = None,
) -> list[Mapping[str, Any]]:
    """Apply post-rank deduplication, optional quotas and the global limit."""
    selected: list[Mapping[str, Any]] = []
    seen_blocks: set[tuple[Any, ...]] = set()
    seen_documents: set[tuple[Any, Any]] = set()
    counts: dict[Any, int] = {}
    for record in ordered:
        library = record.get("knowledge_base_id", record.get("knowledge_id"))
        quota = quotas.get(library) if quotas is not None else None
        if quota is not None and counts.get(library, 0) >= quota:
            continue
        identity = block_identity(record)
        if identity in seen_blocks:
            continue
        document_key = (library, record.get("document_id"))
        if (
            deduplicate_by_document
            and record.get("document_id") is not None
            and document_key in seen_documents
        ):
            continue
        seen_blocks.add(identity)
        if record.get("document_id") is not None:
            seen_documents.add(document_key)
        counts[library] = counts.get(library, 0) + 1
        selected.append(record)
        if len(selected) >= limit:
            break
    return selected


def mark_rerank_order(records: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    """Attach final rank while keeping original recall scores and identities."""
    return [
        {**dict(record), RERANK_ORDER_KEY: rank}
        for rank, record in enumerate(records, start=1)
    ]


def has_valid_rerank_order(records: Sequence[Mapping[str, Any]]) -> bool:
    """Return whether records carry unique positive final-order ranks."""
    if not records:
        return False
    ranks: set[int] = set()
    for record in records:
        rank = record.get(RERANK_ORDER_KEY)
        if type(rank) is not int or rank <= 0 or rank in ranks:
            return False
        ranks.add(rank)
    return True
