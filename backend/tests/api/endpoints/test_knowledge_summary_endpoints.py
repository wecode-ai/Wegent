# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from datetime import datetime

from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument
from app.models.user import User
from app.services.knowledge.summary_service import SummaryService


def _create_kb_with_summary(
    test_db: Session,
    test_user: User,
    *,
    summary_enabled: bool = True,
    summary: dict | None = None,
) -> Kind:
    kb = Kind(
        user_id=test_user.id,
        kind="KnowledgeBase",
        name=f"summary-kb-{test_user.id}-{datetime.now().timestamp()}",
        namespace="default",
        json={
            "apiVersion": "agent.wecode.io/v1",
            "kind": "KnowledgeBase",
            "metadata": {
                "name": "summary-kb",
                "namespace": "default",
            },
            "spec": {
                "name": "Summary KB",
                "description": "Knowledge base for summary endpoint tests",
                "summaryEnabled": summary_enabled,
                "summary": summary,
            },
            "status": {"state": "Available"},
        },
        created_at=datetime.now(),
        updated_at=datetime.now(),
    )
    test_db.add(kb)
    test_db.commit()
    test_db.refresh(kb)
    return kb


def test_update_kb_summary_rejects_whitespace_only_content(
    test_client: TestClient,
    test_db: Session,
    test_user: User,
    test_token: str,
):
    kb = _create_kb_with_summary(
        test_db,
        test_user,
        summary={"status": "pending"},
    )

    response = test_client.put(
        f"/api/knowledge-bases/{kb.id}/summary",
        headers={"Authorization": f"Bearer {test_token}"},
        json={"long_summary": "   "},
    )

    assert response.status_code == 422
    body = response.json()
    assert body["detail"] == "Request parameter validation failed"


def test_kb_summary_counts_completed_documents_in_one_read(test_db: Session) -> None:
    for summary in (
        {"status": "completed", "short_summary": "正文", "topics": ["a", "b"]},
        {"status": "completed", "short_summary": ""},
        {"status": "completed"},
        {"status": "Completed", "short_summary": "wrong case"},
        {"status": "completed ", "short_summary": "trailing space"},
        None,
    ):
        test_db.add(
            KnowledgeDocument(
                kind_id=1,
                user_id=1,
                name="doc",
                file_extension="txt",
                is_active=True,
                summary=summary,
            )
        )
    test_db.flush()

    statements = []

    def capture(_conn, _cursor, statement, *_) -> None:
        statements.append(statement)

    connection = test_db.connection()
    event.listen(connection, "before_cursor_execute", capture)
    try:
        result = SummaryService(test_db)._get_document_aggregation(1)
    finally:
        event.remove(connection, "before_cursor_execute", capture)

    assert len(statements) == 1
    assert result.completed_count == 3
    assert result.aggregated_text == "## Document 1: doc\nSummary: 正文\nTopics: a, b\n"
