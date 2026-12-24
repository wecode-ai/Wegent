# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for the navigation a reader is given.

The hierarchy lives in the paths and the order on the knowledge base, and the client
renders what it is handed rather than merging the two itself. So what is pinned here
is that the two arrive already reconciled — including the case neither of them
describes on its own: a section that holds pages but is not one.
"""

import pytest
from sqlalchemy.orm import Session

from app.models.kind import Kind
from app.models.knowledge import ContentOrigin, KnowledgeDocument
from app.services.knowledge.code_wiki.navigation import page_tree
from app.services.knowledge.code_wiki.projection_plan import PAGE_PATH_KEY
from app.services.knowledge.code_wiki.publisher import PAGE_ORDER_KEY

KIND_ID = 771


@pytest.fixture
def knowledge_base(test_db: Session) -> Kind:
    kind = Kind(
        id=KIND_ID,
        kind="KnowledgeBase",
        name="kb-nav",
        namespace="default",
        user_id=1,
        json={"spec": {"name": "wiki", "kbType": "code_wiki"}},
        is_active=True,
    )
    test_db.add(kind)
    test_db.flush()
    return kind


def _page(test_db: Session, path: str, title: str) -> KnowledgeDocument:
    document = KnowledgeDocument(
        kind_id=KIND_ID,
        attachment_id=1,
        name=title,
        file_extension="md",
        file_size=1,
        user_id=1,
        folder_id=0,
        origin=ContentOrigin.GENERATED.value,
        source_config={PAGE_PATH_KEY: path},
    )
    test_db.add(document)
    test_db.flush()
    return document


def _order(test_db: Session, knowledge_base: Kind, paths: list[str]) -> None:
    payload = dict(knowledge_base.json or {})
    spec = dict(payload.get("spec", {}))
    spec[PAGE_ORDER_KEY] = paths
    payload["spec"] = spec
    knowledge_base.json = payload
    test_db.flush()


def _shape(nodes) -> list:
    return [(node.path, _shape(node.children)) for node in nodes]


def test_a_page_nests_under_the_page_whose_path_prefixes_it(
    test_db: Session, knowledge_base: Kind
):
    _page(test_db, "architecture", "Architecture")
    _page(test_db, "architecture/backend", "Backend")

    assert _shape(page_tree(test_db, knowledge_base)) == [
        ("architecture", [("architecture/backend", [])])
    ]
