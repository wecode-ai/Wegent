# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for writing pages into a version by path.

Matching on path rather than title is what keeps a page's document id — and with it
its RAG index entry and any stored citation — stable when the agent rewords a heading.
"""

from datetime import datetime
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.models.wiki import (
    WikiContent,
    WikiGeneration,
    WikiGenerationStatus,
    WikiGenerationType,
)
from app.schemas.wiki import (
    WikiContentSection,
    WikiContentSummary,
    WikiContentWriteRequest,
)
from app.services.knowledge.code_wiki.version_store import page_path_of
from app.services.wiki_service import WikiService

KIND_ID = 91


@pytest.fixture
def generation(test_db: Session) -> WikiGeneration:
    record = WikiGeneration(
        project_id=1,
        kind_id=KIND_ID,
        user_id=1,
        task_id=0,
        team_id=1,
        generation_type=WikiGenerationType.INCREMENTAL,
        source_snapshot={},
        status=WikiGenerationStatus.RUNNING,
        # The column defaults to a string literal, which SQLite refuses.
        completed_at=datetime(1970, 1, 1),
    )
    test_db.add(record)
    test_db.flush()
    return record


def _write(db: Session, generation: WikiGeneration, *sections: WikiContentSection):
    WikiService().save_generation_contents(
        db,
        WikiContentWriteRequest(generation_id=generation.id, sections=list(sections)),
    )


def _section(path: str | None, title: str, content: str = "body") -> WikiContentSection:
    return WikiContentSection(type="chapter", title=title, content=content, path=path)


def _knowledge_base(db: Session):
    """The run only concludes as a code wiki's when its kind_id names a real one."""
    from app.models.kind import Kind

    kind = Kind(
        id=KIND_ID,
        kind="KnowledgeBase",
        name="kb-content-write",
        namespace="default",
        user_id=1,
        json={"spec": {"name": "wiki", "kbType": "code_wiki"}},
        is_active=True,
    )
    db.add(kind)
    db.flush()
    return kind


def _pages(db: Session, generation_id: int) -> list[WikiContent]:
    return (
        db.query(WikiContent).filter(WikiContent.generation_id == generation_id).all()
    )


def test_a_page_is_written_with_its_path(test_db: Session, generation: WikiGeneration):
    _write(test_db, generation, _section("architecture/backend", "Backend"))

    (page,) = _pages(test_db, generation.id)
    assert page_path_of(page) == "architecture/backend"
    assert page.title == "Backend"


def test_a_rejected_write_leaves_the_version_unchanged(
    test_db: Session, generation: WikiGeneration
):
    _write(test_db, generation, _section("index", "Index"))

    with pytest.raises(HTTPException):
        _write(test_db, generation, _section("bad\\path", "Bad"))

    assert {page_path_of(page) for page in _pages(test_db, generation.id)} == {"index"}


# --- removals ---------------------------------------------------------------


def _remove(db: Session, generation: WikiGeneration, *paths: str):
    WikiService().save_generation_contents(
        db,
        WikiContentWriteRequest(
            generation_id=generation.id, sections=[], removed_paths=list(paths)
        ),
    )


# --- reading a page back ----------------------------------------------------


def test_a_skill_identity_token_is_accepted(test_db, test_user):
    """What a skill running inside an executor actually holds.

    The task token it is also given carries no `sub` claim, so the ordinary user
    lookup rejects it — which surfaced as "Invalid authorization token" with the
    write API reachable only by the fixed operator token no executor is issued.
    """
    from app.api.endpoints.wiki import _verify_internal_token
    from app.services.auth import create_skill_identity_token

    token = create_skill_identity_token(
        user_id=test_user.id,
        user_name=test_user.user_name,
        runtime_type="executor",
        runtime_name="task-1-subtask-1",
    )

    # Raises when refused; returning is the assertion.
    _verify_internal_token(authorization=f"Bearer {token}", db=test_db)


def test_a_skill_identity_token_for_a_missing_user_is_refused(test_db):
    """The token proves what it says, not that the account still exists."""
    import pytest
    from fastapi import HTTPException

    from app.api.endpoints.wiki import _verify_internal_token
    from app.services.auth import create_skill_identity_token

    token = create_skill_identity_token(
        user_id=987654,
        user_name="ghost",
        runtime_type="executor",
        runtime_name="task-1-subtask-1",
    )

    with pytest.raises(HTTPException):
        _verify_internal_token(authorization=f"Bearer {token}", db=test_db)


def test_writer_does_not_recast_jwt_lookup_failures_as_invalid_tokens(
    test_db: Session, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.api.endpoints.wiki import _verify_internal_token
    from app.core import security

    monkeypatch.setattr(
        security,
        "get_current_user_from_token",
        Mock(side_effect=RuntimeError("database unavailable")),
    )

    with pytest.raises(RuntimeError, match="database unavailable"):
        _verify_internal_token(authorization="Bearer valid-token", db=test_db)


# --- who may read the version an agent is writing ----------------------------


def _generation(db: Session, *, user_id: int) -> WikiGeneration:
    record = WikiGeneration(
        project_id=1,
        kind_id=0,
        user_id=user_id,
        task_id=0,
        team_id=1,
        generation_type=WikiGenerationType.INCREMENTAL,
        source_snapshot={},
        status=WikiGenerationStatus.RUNNING,
        completed_at=datetime(1970, 1, 1),
    )
    db.add(record)
    db.flush()
    return record


def test_an_unscoped_writer_identity_is_refused(test_db):
    """The writer has no trusted anonymous or fixed-token caller path."""
    import pytest
    from fastapi import HTTPException

    from app.api.endpoints.wiki import _assert_caller_owns_generation

    generation = _generation(test_db, user_id=4242)

    with pytest.raises(HTTPException) as refused:
        _assert_caller_owns_generation(test_db, None, generation.id)

    assert refused.value.status_code == 403
