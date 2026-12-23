# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Timing span extraction for the Python-owned Chat Shell path."""

from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

from app.services.execution.timing_spans import persist_chat_shell_timing
from shared.models import EventType, ExecutionEvent
from shared.models.db.task_timing_span import TaskTimingSpan


def _event() -> ExecutionEvent:
    return ExecutionEvent(
        type=EventType.DONE.value,
        task_id=7,
        subtask_id=11,
        result={
            "model_calls": [
                {
                    "startedAt": 1_000,
                    "firstTokenAt": 1_100,
                    "finishedAt": 1_200,
                    "model": "test-model",
                    "provider": "test-provider",
                    "attempt": 1,
                }
            ]
        },
        data={
            "timing": {
                "contextAssemblyStartedAt": 900,
                "contextAssemblyFinishedAt": 950,
                "agentStartedAt": 1_000,
                "agentFinishedAt": 1_300,
            }
        },
    )


def _create_timing_span_table(engine) -> None:
    """Create the production timing table with SQLite-compatible autoincrement."""
    with engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE task_timing_spans ("
                "id INTEGER PRIMARY KEY AUTOINCREMENT, "
                "task_id BIGINT NOT NULL, subtask_id BIGINT, "
                "parent_span_id VARCHAR(100) NOT NULL DEFAULT '', "
                "span_id VARCHAR(100) NOT NULL, kind VARCHAR(32) NOT NULL, "
                "actor_id VARCHAR(200) NOT NULL DEFAULT '', "
                "actor_type VARCHAR(32) NOT NULL DEFAULT '', "
                "actor_label VARCHAR(300) NOT NULL DEFAULT '', "
                "status VARCHAR(24) NOT NULL DEFAULT 'running', "
                "start_at_ms BIGINT, end_at_ms BIGINT, duration_ms BIGINT, "
                "clock VARCHAR(64) NOT NULL DEFAULT '', "
                "source VARCHAR(100) NOT NULL DEFAULT '', "
                "metadata JSON NOT NULL, "
                "created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "
                "updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP, "
                "UNIQUE(span_id))"
            )
        )


def test_persist_chat_shell_timing_creates_context_agent_and_model_spans(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'timing-spans.db'}")
    _create_timing_span_table(engine)
    Session = sessionmaker(bind=engine)

    with Session() as db:
        persist_chat_shell_timing(db, _event(), executor_name="chat")
        db.commit()
        spans = db.query(TaskTimingSpan).order_by(TaskTimingSpan.span_id).all()

    assert [span.kind for span in spans] == [
        "agent",
        "context_assembly",
        "agent",
    ]
    runtime_span, context_span, model_span = spans
    agent_span = next(
        span for span in (runtime_span, model_span) if span.actor_type == "runtime"
    )
    assert agent_span.actor_type == "runtime"
    assert agent_span.start_at_ms == 1_000
    assert agent_span.end_at_ms == 1_300
    assert agent_span.duration_ms == 300
    assert model_span.actor_type == "model"
    assert model_span.parent_span_id == agent_span.span_id
    assert model_span.metadata_json["timeToFirstTokenMs"] == 100
    assert context_span.start_at_ms == 900
    assert context_span.end_at_ms == 950
    assert context_span.source == "chat"


def test_persist_chat_shell_timing_does_not_overwrite_existing_spans(tmp_path):
    engine = create_engine(f"sqlite:///{tmp_path / 'timing-spans.db'}")
    _create_timing_span_table(engine)
    Session = sessionmaker(bind=engine)

    with Session() as db:
        db.add(
            TaskTimingSpan(
                task_id=7,
                subtask_id=11,
                span_id="task-7-subtask-11-agent",
                kind="agent",
                actor_id="Earlier value",
                actor_type="runtime",
                actor_label="Earlier value",
                status="running",
                start_at_ms=900,
                end_at_ms=None,
                clock="executor",
                source="earlier-source",
                metadata_json={"existing": True},
            )
        )
        db.commit()

        persist_chat_shell_timing(db, _event(), executor_name="chat")
        db.commit()
        spans = db.query(TaskTimingSpan).order_by(TaskTimingSpan.span_id).all()

    assert len(spans) == 3
    agent_span = next(
        span for span in spans if span.kind == "agent" and span.actor_type == "runtime"
    )
    assert agent_span.actor_id == "Earlier value"
    assert agent_span.source == "earlier-source"
    assert agent_span.metadata_json == {"existing": True}
    assert agent_span.status == "completed"
    assert agent_span.end_at_ms == 1_300
    assert agent_span.duration_ms == 400
