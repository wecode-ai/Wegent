# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for the agent's final submission reaching the knowledge base.

The agent has one channel back to the server, and the last thing it sends through it
is a summary saying the run finished. For a code wiki that has to do more than record
a status: the version is offered to the publish gate and projected into the knowledge
base. These tests cover that handoff, including the case it must not affect — the
legacy wiki, which writes through the same endpoint and only records a status.
"""

from dataclasses import dataclass, field
from datetime import datetime

import pytest
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import KnowledgeDocument
from app.models.user import User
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
from app.services.knowledge.code_wiki.generation import (
    SOURCE_TRACKED_FILE_COUNT_KEY,
    published_commit,
    published_tracked_file_count,
)
from app.services.knowledge.code_wiki.publish_gate import PUBLISH_GATE_EXT_KEY
from app.services.knowledge.code_wiki.publisher import published_generation_id
from app.services.knowledge.code_wiki.version_store import set_page_path
from app.services.wiki_service import WikiService

HEAD = "aaaaaaa"


@dataclass
class FakeEffects:
    written: list[str] = field(default_factory=list)
    next_id: int = 9000

    def _write(self, *, filename: str, content: str) -> int:
        self.next_id += 1
        self.written.append(filename)
        return self.next_id


@pytest.fixture
def no_side_effects(monkeypatch) -> FakeEffects:
    from app.services.knowledge.code_wiki import runner
    from app.services.knowledge.code_wiki.projection import ProjectionSideEffects

    fake = FakeEffects()
    monkeypatch.setattr(
        runner,
        "build_projection_side_effects",
        lambda db, *, knowledge_base, user: ProjectionSideEffects(
            write_attachment=fake._write,
            delete_attachment=lambda _: None,
            delete_rag_document=lambda _: None,
            enqueue_reindex=lambda _: None,
        ),
    )
    return fake


@pytest.fixture
def knowledge_base(test_db: Session, test_user: User) -> Kind:
    kind = Kind(
        kind="KnowledgeBase",
        name="kb-submit",
        namespace="default",
        user_id=test_user.id,
        json={"spec": {"name": "wiki", "kbType": "code_wiki"}},
        is_active=True,
    )
    test_db.add(kind)
    test_db.flush()
    return kind


def _generation(test_db: Session, user: User, kind_id: int) -> WikiGeneration:
    record = WikiGeneration(
        project_id=0,
        kind_id=kind_id,
        user_id=user.id,
        task_id=1,
        team_id=1,
        generation_type=WikiGenerationType.FULL,
        source_snapshot={},
        status=WikiGenerationStatus.RUNNING,
        completed_at=datetime(1970, 1, 1),
    )
    test_db.add(record)
    test_db.flush()
    return record


def _seed_page(test_db: Session, generation: WikiGeneration, path: str):
    entry = WikiContent(
        generation_id=generation.id,
        type="chapter",
        title=path,
        content="body",
        parent_id=0,
    )
    set_page_path(entry, path)
    test_db.add(entry)
    test_db.flush()


def _submit(db: Session, generation: WikiGeneration, **summary_fields):
    WikiService().save_generation_contents(
        db,
        WikiContentWriteRequest(
            generation_id=generation.id,
            sections=[],
            summary=WikiContentSummary(**summary_fields),
        ),
    )


def _documents(db: Session, kind_id: int) -> list[KnowledgeDocument]:
    return (
        db.query(KnowledgeDocument).filter(KnowledgeDocument.kind_id == kind_id).all()
    )


def test_completing_a_code_wiki_run_publishes_it_into_the_knowledge_base(
    test_db: Session,
    knowledge_base: Kind,
    test_user: User,
    no_side_effects: FakeEffects,
):
    generation = _generation(test_db, test_user, knowledge_base.id)
    _seed_page(test_db, generation, "index")

    _submit(test_db, generation, status="COMPLETED", head_commit=HEAD)

    assert published_generation_id(knowledge_base) == generation.id
    assert [doc.name for doc in _documents(test_db, knowledge_base.id)] == ["index"]


# --- what the agent is told when the run concludes ---------------------------


def _conclude(
    test_db: Session,
    generation: WikiGeneration,
    *,
    sections: list[WikiContentSection] | None = None,
    **summary_fields,
) -> dict:
    """Conclude a run through the endpoint the agent actually calls.

    Through the endpoint rather than the service because the correction is assembled
    there: the gate finds the broken diagrams, and turning them into an instruction is
    the last step. Testing the service would leave that step unexercised, which is the
    state this whole change exists to end -- the check has been running since it was
    written and its findings reached nobody.
    """
    from app.api.endpoints.wiki import save_wiki_generation_contents

    caller = test_db.get(User, generation.user_id)
    assert caller is not None

    return save_wiki_generation_contents(
        payload=WikiContentWriteRequest(
            generation_id=generation.id,
            sections=sections or [],
            summary=WikiContentSummary(**summary_fields),
        ),
        caller=caller,
        wiki_db=test_db,
    )


BROKEN_DIAGRAM = "```mermaid\nflowchart TD\n  subgraph RPC[RPC]\n    RPC[Request processor]\n  end\n```"
