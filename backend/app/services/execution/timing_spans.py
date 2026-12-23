# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Task timing span extraction and idempotent persistence."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Optional

from sqlalchemy import select
from sqlalchemy.orm import Session

from shared.models import ExecutionEvent

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class NewTimingSpan:
    """A timing span extracted from one execution event."""

    span_id: str
    kind: str
    parent_span_id: str = ""
    actor_id: str = ""
    actor_type: str = "runtime"
    actor_label: str = ""
    status: str = "running"
    start_at_ms: Optional[int] = None
    end_at_ms: Optional[int] = None
    metadata: Optional[dict[str, Any]] = None


def persist_chat_shell_timing(
    db: Session,
    event: ExecutionEvent,
    *,
    executor_name: Optional[str] = None,
    executor_namespace: Optional[str] = None,
) -> None:
    """Persist timing spans for the Python-owned in-process chat path."""
    from shared.models.db.task_timing_span import TaskTimingSpan

    spans = _terminal_timing_spans(event)
    if event.type == "done":
        spans.extend(_model_call_spans(event))

    for span in spans:
        existing = db.scalar(
            select(TaskTimingSpan).where(TaskTimingSpan.span_id == span.span_id)
        )
        if existing is None:
            db.add(
                TaskTimingSpan(
                    task_id=event.task_id,
                    subtask_id=event.subtask_id,
                    parent_span_id=span.parent_span_id,
                    span_id=span.span_id,
                    kind=span.kind,
                    actor_id=span.actor_id,
                    actor_type=span.actor_type,
                    actor_label=span.actor_label,
                    status=span.status,
                    start_at_ms=span.start_at_ms,
                    end_at_ms=span.end_at_ms,
                    duration_ms=_duration_ms(span.start_at_ms, span.end_at_ms),
                    clock="executor",
                    source=_executor_source(executor_name, executor_namespace),
                    metadata_json=span.metadata or {},
                )
            )
            continue

        existing.subtask_id = existing.subtask_id or event.subtask_id
        existing.parent_span_id = existing.parent_span_id or span.parent_span_id
        existing.actor_id = existing.actor_id or span.actor_id
        existing.actor_type = existing.actor_type or span.actor_type
        existing.actor_label = existing.actor_label or span.actor_label
        if existing.status in {"running", "waiting"}:
            existing.status = span.status
        if existing.start_at_ms is None:
            existing.start_at_ms = span.start_at_ms
        if existing.end_at_ms is None:
            existing.end_at_ms = span.end_at_ms
        existing.duration_ms = _duration_ms(existing.start_at_ms, existing.end_at_ms)
        existing.clock = existing.clock or "executor"
        existing.source = existing.source or _executor_source(
            executor_name, executor_namespace
        )
        if not existing.metadata_json:
            existing.metadata_json = span.metadata or {}

    db.flush()


def _executor_source(
    executor_name: Optional[str],
    executor_namespace: Optional[str],
) -> str:
    if executor_name and executor_namespace:
        return f"{executor_name}/{executor_namespace}"
    return executor_name or executor_namespace or "executor"


def _terminal_timing_spans(event: ExecutionEvent) -> list[NewTimingSpan]:
    timing = event.data.get("timing")
    if not isinstance(timing, dict):
        return []

    terminal_status = "failed" if event.type == "error" else "completed"

    boundaries = (
        (
            "context_assembly",
            "Context assembly",
            "contextAssemblyStartedAt",
            "contextAssemblyFinishedAt",
        ),
        (
            "agent",
            "Agent execution",
            "agentStartedAt",
            "agentFinishedAt",
        ),
    )
    return [
        NewTimingSpan(
            span_id=f"task-{event.task_id}-subtask-{event.subtask_id}-{kind}",
            kind=kind,
            actor_id=label,
            actor_type="runtime",
            actor_label=label,
            status=terminal_status if end_at_ms is not None else "running",
            start_at_ms=start_at_ms,
            end_at_ms=end_at_ms,
            metadata={
                "startBoundary": start_key,
                "endBoundary": end_key,
            },
        )
        for kind, label, start_key, end_key in boundaries
        for start_at_ms, end_at_ms in (
            (
                _integer(timing, start_key),
                _integer(timing, end_key),
            ),
        )
        if start_at_ms is not None or end_at_ms is not None
    ]


def _model_call_spans(event: ExecutionEvent) -> list[NewTimingSpan]:
    result = event.result or {}
    calls = result.get("model_calls")
    if not isinstance(calls, list):
        return []

    spans = []
    for index, call in enumerate(calls):
        if not isinstance(call, dict):
            continue
        start_at_ms = _integer(call, "startedAt")
        end_at_ms = _integer(call, "finishedAt")
        if start_at_ms is None or end_at_ms is None or end_at_ms < start_at_ms:
            continue
        model = str(call.get("model") or "unknown")
        provider = str(call.get("provider") or "unknown")
        first_token_at_ms = _integer(call, "firstTokenAt")
        attempt = call.get("attempt")
        if not isinstance(attempt, int):
            attempt = index
        spans.append(
            NewTimingSpan(
                span_id=(
                    f"task-{event.task_id}-subtask-{event.subtask_id}"
                    f"-model-call-{index}"
                ),
                kind="agent",
                parent_span_id=f"task-{event.task_id}-subtask-{event.subtask_id}-agent",
                actor_id=f"{provider}/{model}",
                actor_type="model",
                actor_label=f"Model call: {model}",
                status="completed",
                start_at_ms=start_at_ms,
                end_at_ms=end_at_ms,
                metadata={
                    "attempt": attempt,
                    "firstTokenAt": first_token_at_ms,
                    "timeToFirstTokenMs": (
                        first_token_at_ms - start_at_ms
                        if first_token_at_ms is not None
                        else None
                    ),
                },
            )
        )
    return spans


def _integer(data: dict[str, Any], key: str) -> Optional[int]:
    value = data.get(key)
    return value if isinstance(value, int) and not isinstance(value, bool) else None


def _duration_ms(
    start_at_ms: Optional[int],
    end_at_ms: Optional[int],
) -> Optional[int]:
    if start_at_ms is None or end_at_ms is None or end_at_ms < start_at_ms:
        return None
    return end_at_ms - start_at_ms
