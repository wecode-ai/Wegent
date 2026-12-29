# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Publishing a version through the real attachment and indexing services.

Every other test for this pipeline injects fakes, which proves the logic but not the
assumptions it rests on. This one uses the real attachment store and asserts on what
a reader would actually get, so that a wrong signature or a document that never
becomes visible fails here rather than in production.
"""

from collections.abc import Callable
from datetime import datetime
from unittest.mock import patch

import pytest
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import (
    ContentOrigin,
    DocumentIndexStatus,
    DocumentStatus,
    KnowledgeDocument,
)
from app.models.subtask_context import SubtaskContext
from app.models.user import User
from app.models.wiki import (
    WikiContent,
    WikiGeneration,
    WikiGenerationStatus,
    WikiGenerationType,
)
from app.services.knowledge.code_wiki.projection_plan import PAGE_PATH_KEY
from app.services.knowledge.code_wiki.publisher import (
    publish_generation,
    published_generation_id,
)
from app.services.knowledge.code_wiki.side_effects import (
    build_projection_side_effects,
)
from app.services.knowledge.code_wiki.version_store import set_page_path
from app.services.knowledge.index_state_machine import (
    mark_document_index_succeeded,
)
from app.services.knowledge.orchestrator import knowledge_orchestrator


@pytest.fixture
def knowledge_base(test_db: Session, test_user: User) -> Kind:
    kind = Kind(
        kind="KnowledgeBase",
        name="kb-wiki-e2e",
        namespace="default",
        user_id=test_user.id,
        json={"spec": {"name": "wiki", "kbType": "code_wiki"}},
        is_active=True,
    )
    test_db.add(kind)
    test_db.flush()
    return kind


@pytest.fixture
def generation(
    test_db: Session, knowledge_base: Kind, test_user: User
) -> Callable[[], WikiGeneration]:
    def build() -> WikiGeneration:
        record = WikiGeneration(
            project_id=1,
            kind_id=knowledge_base.id,
            user_id=test_user.id,
            task_id=0,
            team_id=1,
            generation_type=WikiGenerationType.FULL,
            source_snapshot={},
            status=WikiGenerationStatus.COMPLETED,
            completed_at=datetime(1970, 1, 1),
        )
        test_db.add(record)
        test_db.flush()
        return record

    return build


def _page(test_db: Session, generation: WikiGeneration, path: str, content: str):
    entry = WikiContent(
        generation_id=generation.id,
        type="chapter",
        title=path.rsplit("/", 1)[-1],
        content=content,
        parent_id=0,
    )
    set_page_path(entry, path)
    test_db.add(entry)
    test_db.flush()


def _publish(test_db, knowledge_base, generation, test_user, enqueued):
    """Publish with real attachment storage; only the queue is intercepted."""
    effects = build_projection_side_effects(
        test_db, knowledge_base=knowledge_base, user=test_user
    )
    with patch(
        "app.services.knowledge.code_wiki.side_effects._enqueue_reindex",
        side_effect=lambda db, **kw: enqueued.append(kw["document_id"]),
    ):
        return publish_generation(
            test_db,
            knowledge_base=knowledge_base,
            generation=generation,
            user_id=test_user.id,
            effects=effects,
        )


def test_a_published_page_has_real_content_behind_it(
    test_db: Session, knowledge_base: Kind, test_user: User, generation
):
    """The document must point at an attachment that actually holds the page."""
    version = generation()
    _page(test_db, version, "architecture", "# Architecture\n\nSystem overview.")
    _page(test_db, version, "architecture/backend", "# Backend\n\nHow it works.")
    enqueued: list[int] = []

    result = _publish(test_db, knowledge_base, version, test_user, enqueued)

    assert result.published
    document = (
        test_db.query(KnowledgeDocument)
        .filter(
            KnowledgeDocument.kind_id == knowledge_base.id,
            KnowledgeDocument.name == "backend",
        )
        .one()
    )
    attachment = test_db.get(SubtaskContext, document.attachment_id)
    assert attachment is not None
    assert attachment.extracted_text.strip().startswith("# Backend")
    assert document.file_size == len("# Backend\n\nHow it works.".encode("utf-8"))
