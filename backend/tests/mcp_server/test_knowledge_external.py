# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for external knowledge MCP tools."""

from datetime import datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from sqlalchemy.orm import Session

from app.api.endpoints.knowledge import list_knowledge_bases
from app.core.rate_limit import ExternalMcpRateLimitStatus
from app.mcp_server import server as mcp_server_module
from app.mcp_server.server import ExternalKnowledgeUser
from app.mcp_server.tools import knowledge_external
from app.models.kind import Kind
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument, KnowledgeFolder
from app.models.namespace import Namespace
from app.models.subtask_context import ContextType, SubtaskContext
from app.models.user import User
from app.schemas.knowledge import ResourceScope
from app.services.knowledge import external_nodes
from app.services.knowledge.catalog import KnowledgeCatalogPage
from app.services.knowledge.external_creator import (
    default_external_knowledge_creator_resolver,
    set_external_knowledge_creator_resolver,
)
from app.services.knowledge.external_document_access import (
    DOWNLOAD_TOKEN_HEADER,
    verify_document_download_token,
)
from app.services.rag.remote_gateway import RemoteRagGatewayError


async def _call_tool(name: str, **arguments) -> dict:
    response = await getattr(knowledge_external, name)(
        **arguments, response_format="structured"
    )
    return response.structuredContent


def _set_external_user(user):
    token = mcp_server_module._external_knowledge_request_user.set(user)
    return token


def _catalog_page(items, total, *, has_more=False, spaces=None):
    return KnowledgeCatalogPage(
        items=items,
        total=total,
        space_counts={},
        has_more=has_more,
        spaces=spaces or {kb.id: ("personal", None) for kb in items},
    )


def _reset_external_user(token) -> None:
    mcp_server_module._external_knowledge_request_user.reset(token)


@pytest.fixture(autouse=True)
def allow_external_search_rate_limit():
    runtime_spec = MagicMock()
    set_external_knowledge_creator_resolver(default_external_knowledge_creator_resolver)
    with (
        patch.object(
            knowledge_external,
            "_search_rate_limit_status",
            return_value=ExternalMcpRateLimitStatus.ALLOWED,
        ),
        patch.object(
            knowledge_external.RagRuntimeResolver,
            "build_query_runtime_spec",
            return_value=runtime_spec,
        ),
    ):
        yield
    set_external_knowledge_creator_resolver(default_external_knowledge_creator_resolver)


def _make_kb(
    kb_id: int,
    user_id: int,
    name: str,
    created_at: datetime,
    *,
    namespace: str = "default",
):
    return SimpleNamespace(
        id=kb_id,
        user_id=user_id,
        namespace=namespace,
        json={"spec": {"name": name, "description": f"{name} description"}},
        created_at=created_at,
        updated_at=created_at,
    )


def _create_kb(
    db,
    kb_id: int,
    user_id: int,
    name: str,
    created_at: datetime,
    *,
    namespace: str = "default",
    description: str | None = None,
    kb_type: str = "notebook",
):
    kb = Kind(
        id=kb_id,
        user_id=user_id,
        kind="KnowledgeBase",
        name=f"kb-{kb_id}",
        namespace=namespace,
        json={
            "spec": {
                "name": name,
                "kbType": kb_type,
                "description": (
                    description if description is not None else f"{name} description"
                ),
            }
        },
        is_active=True,
        created_at=created_at,
        updated_at=created_at,
    )
    db.add(kb)
    return kb


def _make_attachment(
    user_id: int,
    *,
    name: str = "document.pdf",
    mime_type: str = "application/pdf",
    file_extension: str = ".pdf",
    file_size: int = 123,
    storage_key: str = "attachments/document.pdf",
    extracted_text: str = "parsed content",
):
    return SubtaskContext(
        subtask_id=0,
        user_id=user_id,
        context_type=ContextType.ATTACHMENT.value,
        name=name,
        status="ready",
        binary_data=b"",
        image_base64="",
        extracted_text=extracted_text,
        text_length=len(extracted_text),
        type_data={
            "original_filename": name,
            "file_extension": file_extension,
            "file_size": file_size,
            "mime_type": mime_type,
            "storage_backend": "mysql",
            "storage_key": storage_key,
        },
    )


@pytest.mark.asyncio
async def test_list_knowledge_bases_rejects_missing_group_name(test_user):
    token = _set_external_user(test_user)
    try:
        result = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            scope=ResourceScope.GROUP.value,
            group_name="  ",
        )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "group_name is required when scope is group",
        "code": "bad_request",
    }


@pytest.mark.asyncio
async def test_list_knowledge_bases_rejects_invalid_input_types(test_user):
    token = _set_external_user(test_user)
    try:
        invalid_scope = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            scope=1,
        )
        invalid_group_name = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            group_name=1,
        )
        invalid_query = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            query=1,
        )
        invalid_owner_user_ids_type = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            owner_user_ids="1",
        )
        invalid_owner_user_ids_item = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            owner_user_ids=[test_user.id, "2"],
        )
        invalid_owner_user_ids_count = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            owner_user_ids=list(
                range(knowledge_external.MAX_KNOWLEDGE_BASE_OWNER_USER_IDS + 1)
            ),
        )
        invalid_limit = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            limit=knowledge_external.MAX_KNOWLEDGE_BASE_LIST_LIMIT + 1,
        )
        invalid_offset = await _call_tool(
            "wegent_kb_list_knowledge_bases",
            offset=-1,
        )
    finally:
        _reset_external_user(token)

    assert invalid_scope == {
        "error": "scope must be a string",
        "code": "bad_request",
    }
    assert invalid_group_name == {
        "error": "group_name must be a string",
        "code": "bad_request",
    }
    assert invalid_query == {
        "error": "query must be a string",
        "code": "bad_request",
    }
    assert invalid_owner_user_ids_type == {
        "error": "owner_user_ids must be a list of integers",
        "code": "bad_request",
    }
    assert invalid_owner_user_ids_item == {
        "error": "owner_user_ids must be a list of integers",
        "code": "bad_request",
    }
    assert invalid_owner_user_ids_count == {
        "error": (
            "owner_user_ids must contain at most "
            f"{knowledge_external.MAX_KNOWLEDGE_BASE_OWNER_USER_IDS} items"
        ),
        "code": "bad_request",
    }
    assert invalid_limit == {
        "error": f"limit must be between 1 and {knowledge_external.MAX_KNOWLEDGE_BASE_LIST_LIMIT}",
        "code": "bad_request",
    }
    assert invalid_offset == {
        "error": "offset must be greater than or equal to 0",
        "code": "bad_request",
    }


@pytest.mark.asyncio
async def test_list_knowledge_bases_sorts_by_created_at_and_normalizes_group_name(
    test_user,
):
    older = _make_kb(
        1,
        test_user.id,
        "Older",
        datetime(2026, 1, 1, 8, 0, 0),
        namespace="team-a",
    )
    newer = _make_kb(
        2,
        test_user.id,
        "Newer",
        datetime(2026, 1, 2, 8, 0, 0),
        namespace="team-a",
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "list_external_knowledge_bases",
                return_value=_catalog_page(
                    [newer, older], 2, spaces={1: ("group", None), 2: ("group", None)}
                ),
            ) as list_kbs,
            patch.object(
                knowledge_external,
                "get_document_counts",
                return_value={1: 2, 2: 1},
            ),
        ):
            mock_db = MagicMock()
            session_local.return_value = mock_db

            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                scope=ResourceScope.GROUP.value,
                group_name=" team-a ",
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert [item["knowledge_base_id"] for item in payload["items"]] == [2, 1]
    assert payload["total"] == 2
    assert payload["total_returned"] == 2
    assert payload["has_more"] is False
    assert payload["limit"] == knowledge_external.DEFAULT_KNOWLEDGE_BASE_LIST_LIMIT
    assert payload["offset"] == 0
    assert payload["items"][0]["document_count"] == 1
    assert payload["items"][0]["namespace_level"] == "group"
    assert payload["items"][0]["namespace_display_name"] == "team-a"
    assert list_kbs.call_args.args == (mock_db,)
    assert list_kbs.call_args.kwargs["user_id"] == test_user.id
    filters = list_kbs.call_args.kwargs["filters"]
    assert filters.scope == ResourceScope.GROUP
    assert filters.group_name == "team-a"


@pytest.mark.asyncio
async def test_list_knowledge_bases_paginates_before_counting_documents(test_user):
    older = _make_kb(1, test_user.id, "Older", datetime(2026, 1, 1, 8, 0, 0))
    middle = _make_kb(2, test_user.id, "Middle", datetime(2026, 1, 2, 8, 0, 0))
    newer = _make_kb(3, test_user.id, "Newer", datetime(2026, 1, 3, 8, 0, 0))

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "list_external_knowledge_bases",
                return_value=_catalog_page([middle], 3, has_more=True),
            ),
            patch.object(
                knowledge_external,
                "get_document_counts",
                return_value={2: 5},
            ) as get_counts,
        ):
            mock_db = MagicMock()
            session_local.return_value = mock_db

            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                limit=1,
                offset=1,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 3
    assert payload["total_returned"] == 1
    assert payload["has_more"] is True
    assert payload["limit"] == 1
    assert payload["offset"] == 1
    assert [item["knowledge_base_id"] for item in payload["items"]] == [2]
    assert payload["items"][0]["document_count"] == 5
    get_counts.assert_called_once_with(mock_db, [2])


@pytest.mark.asyncio
async def test_list_knowledge_bases_filters_by_owner_user_ids_in_sql_query(
    test_db,
    test_user,
):
    owner = User(user_name="owner-filter", password_hash="x", is_active=True)
    other_owner = User(user_name="owner-other", password_hash="x", is_active=True)
    test_db.add_all([owner, other_owner])
    test_db.flush()

    namespace = Namespace(
        name="corp-owner-filter",
        display_name="Corp Owner Filter",
        owner_user_id=test_user.id,
        level="organization",
        is_active=True,
    )
    test_db.add(namespace)
    now = datetime(2026, 1, 2, 10, 0, 0)
    _create_kb(
        test_db,
        21,
        owner.id,
        "Match Owner",
        now + timedelta(minutes=2),
        namespace=namespace.name,
    )
    _create_kb(
        test_db,
        22,
        other_owner.id,
        "Match Other",
        now + timedelta(minutes=1),
        namespace=namespace.name,
    )
    _create_kb(test_db, 23, owner.id, "Different", now, namespace=namespace.name)
    test_db.commit()

    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "SessionLocal", return_value=test_db):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                scope=ResourceScope.ORGANIZATION.value,
                query="match",
                owner_user_ids=[owner.id],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 1
    assert payload["total_returned"] == 1
    assert payload["has_more"] is False
    assert [item["knowledge_base_id"] for item in payload["items"]] == [21]
    assert payload["items"][0]["creator"] == {
        "user_id": owner.id,
        "user_name": "owner-filter",
        "attributes": {},
    }


@pytest.mark.asyncio
async def test_list_knowledge_bases_sql_filters_do_not_expand_access(
    test_db,
    test_user,
):
    owner = User(user_name="private-owner-filter", password_hash="x", is_active=True)
    test_db.add(owner)
    test_db.flush()
    _create_kb(
        test_db,
        24,
        owner.id,
        "Private Owner",
        datetime(2026, 1, 2, 10, 30, 0),
        namespace="private-team",
    )
    test_db.commit()

    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "SessionLocal", return_value=test_db):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                owner_user_ids=[owner.id],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 0
    assert payload["items"] == []


@pytest.mark.asyncio
async def test_list_knowledge_bases_sql_orders_and_pages_after_filtering(
    test_db,
    test_user,
):
    namespace = Namespace(
        name="corp-page-filter",
        display_name="Corp Page Filter",
        owner_user_id=test_user.id,
        level="organization",
        is_active=True,
    )
    test_db.add(namespace)
    now = datetime(2026, 1, 3, 9, 0, 0)
    _create_kb(test_db, 51, test_user.id, "Page", now, namespace=namespace.name)
    _create_kb(
        test_db,
        52,
        test_user.id,
        "Page",
        now,
        namespace=namespace.name,
    )
    _create_kb(
        test_db,
        53,
        test_user.id,
        "Page",
        now + timedelta(minutes=2),
        namespace=namespace.name,
    )
    _create_kb(
        test_db,
        54,
        test_user.id,
        "Another Library",
        now,
        namespace=namespace.name,
        description="page",
    )
    _create_kb(
        test_db,
        55,
        test_user.id,
        "Page Code",
        now,
        namespace=namespace.name,
        kb_type="code_wiki",
    )
    _create_kb(test_db, 56, test_user.id, "Page Personal", now)
    test_db.commit()

    web_page = list_knowledge_bases(
        scope="all",
        group_name=None,
        query="  pAgE  ",
        catalog=True,
        include_code=False,
        space_level="organization",
        limit=1,
        offset=1,
        db=test_db,
        current_user=test_user,
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external,
                "get_document_counts",
                return_value={52: 7},
            ) as get_counts,
        ):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                space_level="organization",
                query="  pAgE  ",
                name_only=True,
                include_code=False,
                limit=1,
                offset=1,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 3
    assert payload["total_returned"] == 1
    assert payload["has_more"] is True
    assert [item["knowledge_base_id"] for item in payload["items"]] == [52]
    assert web_page.total == payload["total"]
    assert web_page.has_more == payload["has_more"]
    assert web_page.space_counts == {"default": 1, namespace.name: 3}
    assert [(item.id, item.namespace_level) for item in web_page.items] == [
        (item["knowledge_base_id"], item["namespace_level"])
        for item in payload["items"]
    ]
    get_counts.assert_called_once_with(test_db, [52])

    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "SessionLocal", return_value=test_db):
            legacy = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                space_level="organization",
                query="page",
                include_code=False,
            )
    finally:
        _reset_external_user(token)
    assert {item["knowledge_base_id"] for item in legacy["items"]} == {51, 52, 53, 54}


@pytest.mark.asyncio
async def test_list_knowledge_bases_sql_query_escapes_like_wildcards(
    test_db,
    test_user,
):
    namespace = Namespace(
        name="corp-like-filter",
        display_name="Corp Like Filter",
        owner_user_id=test_user.id,
        level="organization",
        is_active=True,
    )
    test_db.add(namespace)
    now = datetime(2026, 1, 3, 10, 0, 0)
    _create_kb(
        test_db,
        61,
        test_user.id,
        "Report %_ Literal",
        now + timedelta(minutes=1),
        namespace=namespace.name,
    )
    _create_kb(
        test_db,
        62,
        test_user.id,
        "Report XY Literal",
        now,
        namespace=namespace.name,
    )
    test_db.commit()

    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "SessionLocal", return_value=test_db):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                scope=ResourceScope.ORGANIZATION.value,
                query="%_",
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 1
    assert [item["knowledge_base_id"] for item in payload["items"]] == [61]


@pytest.mark.asyncio
async def test_list_knowledge_bases_empty_owner_user_ids_is_unfiltered(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 2, 11, 0, 0)
    first = _make_kb(31, test_user.id, "First", now)
    second = _make_kb(32, test_user.id + 1, "Second", now + timedelta(minutes=1))

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "list_external_knowledge_bases",
                return_value=_catalog_page([second, first], 2),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
                owner_user_ids=[],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 2
    assert [item["knowledge_base_id"] for item in payload["items"]] == [32, 31]


@pytest.mark.asyncio
async def test_list_knowledge_bases_falls_back_when_creator_resolver_fails(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 2, 12, 0, 0)
    kb = _make_kb(41, test_user.id, "Fallback Owner", now)

    def failing_creator_resolver(db, user_ids):
        db.add(
            User(
                user_name=test_user.user_name,
                password_hash="duplicate",
                is_active=True,
            )
        )
        db.flush()
        return {}

    set_external_knowledge_creator_resolver(failing_creator_resolver)

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "list_external_knowledge_bases",
                return_value=_catalog_page([kb], 1),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total"] == 1
    assert payload["items"][0]["creator"] == {
        "user_id": test_user.id,
        "user_name": test_user.user_name,
        "attributes": {},
    }


@pytest.mark.asyncio
async def test_list_knowledge_bases_returns_namespace_fields(test_db, test_user):
    now = datetime(2026, 1, 4, 8, 0, 0)
    group_namespace = Namespace(
        name="team-a",
        display_name="Team Alpha",
        owner_user_id=test_user.id,
        level="group",
        is_active=True,
    )
    organization_namespace = Namespace(
        name="corp",
        display_name="Acme Corp",
        owner_user_id=test_user.id,
        level="organization",
        is_active=True,
    )
    test_db.add_all([group_namespace, organization_namespace])
    test_db.commit()

    personal_kb = _make_kb(1, test_user.id, "Personal", now)
    shared_kb = _make_kb(2, test_user.id + 1, "Shared", now + timedelta(minutes=1))
    group_kb = _make_kb(
        3, test_user.id + 2, "Group", now + timedelta(minutes=2), namespace="team-a"
    )
    organization_kb = _make_kb(
        4,
        test_user.id + 3,
        "Organization",
        now + timedelta(minutes=3),
        namespace="corp",
    )
    missing_namespace_kb = _make_kb(
        5,
        test_user.id,
        "Missing Namespace",
        now + timedelta(minutes=4),
        namespace="legacy-team",
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "list_external_knowledge_bases",
                return_value=_catalog_page(
                    [
                        personal_kb,
                        shared_kb,
                        group_kb,
                        organization_kb,
                        missing_namespace_kb,
                    ],
                    5,
                    spaces={
                        1: ("personal", None),
                        2: ("personal", None),
                        3: ("group", "Team Alpha"),
                        4: ("organization", "Acme Corp"),
                        5: ("group", None),
                    },
                ),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
            )
    finally:
        _reset_external_user(token)

    items = {item["knowledge_base_id"]: item for item in result["items"]}
    assert items[1]["namespace_level"] == "personal"
    assert items[1]["namespace_display_name"] == "personal"
    assert items[2]["namespace_level"] == "personal"
    assert items[2]["namespace_display_name"] == "personal"
    assert items[3]["namespace_level"] == "group"
    assert items[3]["namespace_display_name"] == "Team Alpha"
    assert items[4]["namespace_level"] == "organization"
    assert items[4]["namespace_display_name"] == "Acme Corp"
    assert items[5]["namespace_level"] == "group"
    assert items[5]["namespace_display_name"] == "legacy-team"


@pytest.mark.asyncio
async def test_list_knowledge_bases_counts_all_documents(test_db, test_user):
    now = datetime(2026, 1, 2, 9, 0, 0)
    kb = _make_kb(3, test_user.id, "KB", now)
    active_doc = KnowledgeDocument(
        kind_id=3,
        attachment_id=0,
        name="active.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    inactive_doc = KnowledgeDocument(
        kind_id=3,
        attachment_id=0,
        name="queued.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=False,
        index_status=DocumentIndexStatus.QUEUED,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add_all([active_doc, inactive_doc])
    test_db.commit()

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "list_external_knowledge_bases",
                return_value=_catalog_page([kb], 1),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_knowledge_bases",
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["items"][0]["document_count"] == 2


@pytest.mark.asyncio
async def test_list_nodes_recursive_counts_nested_nodes_and_sorts(test_db, test_user):
    now = datetime(2026, 1, 3, 8, 0, 0)
    root_folder = KnowledgeFolder(
        kind_id=10,
        parent_id=0,
        name="Root folder",
        created_at=now - timedelta(hours=1),
        updated_at=now,
    )
    child_folder = KnowledgeFolder(
        kind_id=10,
        parent_id=0,
        name="Child folder",
        created_at=now,
        updated_at=now,
    )
    test_db.add_all([root_folder, child_folder])
    test_db.flush()

    child_doc = KnowledgeDocument(
        kind_id=10,
        attachment_id=0,
        name="child.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=child_folder.id,
        created_at=now,
        updated_at=now,
    )
    root_doc = KnowledgeDocument(
        kind_id=10,
        attachment_id=0,
        name="root.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now + timedelta(hours=1),
        updated_at=now,
    )
    test_db.add_all([child_doc, root_doc])
    test_db.commit()

    kb = _make_kb(10, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=10,
                recursive=True,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total_returned"] == 4
    assert [item["node_id"] for item in payload["items"]] == [
        f"folder:{child_folder.id}",
        f"folder:{root_folder.id}",
        f"document:{root_doc.id}",
    ]
    assert payload["items"][0]["children"][0]["node_id"] == f"document:{child_doc.id}"


@pytest.mark.asyncio
async def test_list_nodes_recursive_rejects_large_root_before_loading_tree(
    test_db,
    test_user,
    monkeypatch,
):
    now = datetime(2026, 1, 3, 8, 30, 0)
    documents = [
        KnowledgeDocument(
            kind_id=14,
            attachment_id=0,
            name=f"doc-{index}.md",
            file_extension="md",
            file_size=10,
            user_id=test_user.id,
            is_active=True,
            index_status=DocumentIndexStatus.SUCCESS,
            source_type="file",
            folder_id=0,
            created_at=now + timedelta(minutes=index),
            updated_at=now,
        )
        for index in range(3)
    ]
    test_db.add_all(documents)
    test_db.commit()

    monkeypatch.setattr(external_nodes, "MAX_RECURSIVE_NODES", 2)
    kb = _make_kb(14, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=14,
                recursive=True,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["code"] == "result_too_large"


@pytest.mark.asyncio
async def test_list_nodes_recursive_folder_scope_ignores_unrelated_nodes(
    test_db,
    test_user,
    monkeypatch,
):
    now = datetime(2026, 1, 3, 8, 45, 0)
    target_folder = KnowledgeFolder(
        kind_id=15,
        parent_id=0,
        name="Target",
        created_at=now,
        updated_at=now,
    )
    test_db.add(target_folder)
    test_db.flush()

    target_doc = KnowledgeDocument(
        kind_id=15,
        attachment_id=0,
        name="target.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=target_folder.id,
        created_at=now,
        updated_at=now,
    )
    unrelated_docs = [
        KnowledgeDocument(
            kind_id=15,
            attachment_id=0,
            name=f"unrelated-{index}.md",
            file_extension="md",
            file_size=10,
            user_id=test_user.id,
            is_active=True,
            index_status=DocumentIndexStatus.SUCCESS,
            source_type="file",
            folder_id=0,
            created_at=now + timedelta(minutes=index + 1),
            updated_at=now,
        )
        for index in range(3)
    ]
    test_db.add_all([target_doc, *unrelated_docs])
    test_db.commit()

    monkeypatch.setattr(external_nodes, "MAX_RECURSIVE_NODES", 2)
    kb = _make_kb(15, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=15,
                folder_id=target_folder.id,
                recursive=True,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total_returned"] == 1
    assert payload["items"][0]["node_id"] == f"document:{target_doc.id}"


@pytest.mark.asyncio
async def test_list_nodes_recursive_folder_scope_returns_nested_subtree(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 3, 8, 50, 0)
    parent_folder = KnowledgeFolder(
        kind_id=17,
        parent_id=0,
        name="Parent",
        created_at=now,
        updated_at=now,
    )
    test_db.add(parent_folder)
    test_db.flush()
    child_folder = KnowledgeFolder(
        kind_id=17,
        parent_id=parent_folder.id,
        name="Child",
        created_at=now + timedelta(minutes=1),
        updated_at=now,
    )
    test_db.add(child_folder)
    test_db.flush()
    nested_doc = KnowledgeDocument(
        kind_id=17,
        attachment_id=0,
        name="nested.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=child_folder.id,
        created_at=now + timedelta(minutes=2),
        updated_at=now,
    )
    test_db.add(nested_doc)
    test_db.commit()

    kb = _make_kb(17, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=17,
                folder_id=parent_folder.id,
                recursive=True,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total_returned"] == 2
    assert payload["items"][0]["node_id"] == f"folder:{child_folder.id}"
    assert payload["items"][0]["children"][0]["node_id"] == f"document:{nested_doc.id}"


@pytest.mark.asyncio
async def test_list_nodes_includes_inactive_documents_by_default(test_db, test_user):
    now = datetime(2026, 1, 3, 9, 0, 0)
    inactive_doc = KnowledgeDocument(
        kind_id=12,
        attachment_id=0,
        name="queued.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=False,
        index_status=DocumentIndexStatus.QUEUED,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(inactive_doc)
    test_db.commit()

    kb = _make_kb(12, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool("wegent_kb_list_nodes", knowledge_base_id=12)
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total_returned"] == 1
    assert payload["items"][0]["node_id"] == f"document:{inactive_doc.id}"
    assert payload["items"][0]["index_status"] == DocumentIndexStatus.QUEUED.value


@pytest.mark.asyncio
async def test_list_nodes_returns_document_capability_metadata(test_db, test_user):
    now = datetime(2026, 1, 3, 9, 30, 0)
    readable_attachment = _make_attachment(
        test_user.id,
        name="readable.pdf",
        mime_type="application/pdf",
        file_extension=".pdf",
        storage_key="attachments/readable.pdf",
        extracted_text="readable text",
    )
    office_attachment = _make_attachment(
        test_user.id,
        name="sheet.xlsx",
        mime_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        file_extension=".xlsx",
        storage_key="attachments/sheet.xlsx",
        extracted_text="sheet text",
    )
    empty_attachment = _make_attachment(
        test_user.id,
        name="empty.txt",
        mime_type="text/plain",
        file_extension=".txt",
        storage_key="",
        extracted_text="",
    )
    test_db.add_all([readable_attachment, office_attachment, empty_attachment])
    test_db.flush()

    docs = [
        KnowledgeDocument(
            kind_id=18,
            attachment_id=readable_attachment.id,
            name="readable.pdf",
            file_extension="pdf",
            file_size=123,
            user_id=test_user.id,
            is_active=True,
            index_status=DocumentIndexStatus.SUCCESS,
            source_type="file",
            folder_id=0,
            created_at=now + timedelta(minutes=3),
            updated_at=now,
        ),
        KnowledgeDocument(
            kind_id=18,
            attachment_id=office_attachment.id,
            name="sheet.xlsx",
            file_extension="xlsx",
            file_size=456,
            user_id=test_user.id,
            is_active=True,
            index_status=DocumentIndexStatus.SUCCESS,
            source_type="file",
            folder_id=0,
            created_at=now + timedelta(minutes=2),
            updated_at=now,
        ),
        KnowledgeDocument(
            kind_id=18,
            attachment_id=empty_attachment.id,
            name="empty.txt",
            file_extension="txt",
            file_size=10,
            user_id=test_user.id,
            is_active=True,
            index_status=DocumentIndexStatus.SUCCESS,
            source_type="file",
            folder_id=0,
            created_at=now + timedelta(minutes=1),
            updated_at=now,
        ),
    ]
    folder = KnowledgeFolder(
        kind_id=18,
        parent_id=0,
        name="Folder",
        created_at=now + timedelta(minutes=4),
        updated_at=now,
    )
    test_db.add_all([folder, *docs])
    test_db.commit()

    kb = _make_kb(18, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=18,
                limit=4,
            )
    finally:
        _reset_external_user(token)

    payload = result
    nodes_by_name = {item["name"]: item for item in payload["items"]}
    assert nodes_by_name["Folder"]["creator"] is None
    assert nodes_by_name["Folder"]["content_readable"] is False
    assert nodes_by_name["Folder"]["downloadable"] is False
    assert nodes_by_name["Folder"]["previewable"] is False
    assert nodes_by_name["readable.pdf"]["creator"] == {
        "user_id": test_user.id,
        "user_name": test_user.user_name,
        "attributes": {},
    }
    assert nodes_by_name["readable.pdf"]["content_readable"] is True
    assert nodes_by_name["readable.pdf"]["downloadable"] is True
    assert nodes_by_name["readable.pdf"]["previewable"] is True
    assert nodes_by_name["readable.pdf"]["mime_type"] == "application/pdf"
    assert nodes_by_name["readable.pdf"]["file_size"] == 123
    assert nodes_by_name["sheet.xlsx"]["content_readable"] is True
    assert nodes_by_name["sheet.xlsx"]["downloadable"] is True
    assert nodes_by_name["sheet.xlsx"]["previewable"] is False
    assert nodes_by_name["empty.txt"]["content_readable"] is False
    assert nodes_by_name["empty.txt"]["downloadable"] is False
    assert nodes_by_name["empty.txt"]["previewable"] is False


@pytest.mark.asyncio
async def test_list_nodes_reports_protected_document_as_not_downloadable(
    test_db, test_user
):
    now = datetime(2026, 1, 3, 9, 45, 0)
    attachment = _make_attachment(test_user.id)
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=19,
        attachment_id=attachment.id,
        name="protected.pdf",
        file_extension="pdf",
        file_size=123,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(19, test_user.id, "Protected KB", now)
    kb.json["spec"]["allowDocumentDownload"] = False
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=19,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["items"][0]["downloadable"] is False
    assert payload["items"][0]["previewable"] is False


@pytest.mark.asyncio
async def test_list_nodes_keeps_document_downloadable_for_exempt_external_user(
    test_db, test_user
):
    now = datetime(2026, 1, 3, 9, 50, 0)
    attachment = _make_attachment(test_user.id)
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=20,
        attachment_id=attachment.id,
        name="exempt.pdf",
        file_extension="pdf",
        file_size=123,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(20, test_user.id, "Protected KB", now)
    kb.json["spec"]["allowDocumentDownload"] = False
    token = _set_external_user(
        ExternalKnowledgeUser(
            id=test_user.id,
            user_name=test_user.user_name,
            document_download_exempt=True,
        )
    )
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=20,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["items"][0]["downloadable"] is True
    assert payload["items"][0]["previewable"] is True


@pytest.mark.asyncio
async def test_list_nodes_can_filter_inactive_documents(test_db, test_user):
    now = datetime(2026, 1, 3, 10, 0, 0)
    inactive_doc = KnowledgeDocument(
        kind_id=13,
        attachment_id=0,
        name="queued.md",
        file_extension="md",
        file_size=10,
        user_id=test_user.id,
        is_active=False,
        index_status=DocumentIndexStatus.QUEUED,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(inactive_doc)
    test_db.commit()

    kb = _make_kb(13, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=13,
                include_inactive=False,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total_returned"] == 0
    assert payload["items"] == []


@pytest.mark.asyncio
async def test_list_nodes_direct_paginates_folders_before_documents(test_db, test_user):
    now = datetime(2026, 1, 3, 11, 0, 0)
    folders = [
        KnowledgeFolder(
            kind_id=16,
            parent_id=0,
            name=f"folder-{index}",
            created_at=now + timedelta(minutes=index),
            updated_at=now,
        )
        for index in range(2)
    ]
    documents = [
        KnowledgeDocument(
            kind_id=16,
            attachment_id=0,
            name=f"doc-{index}.md",
            file_extension="md",
            file_size=10,
            user_id=test_user.id,
            is_active=True,
            index_status=DocumentIndexStatus.SUCCESS,
            source_type="file",
            folder_id=0,
            created_at=now + timedelta(minutes=index + 10),
            updated_at=now,
        )
        for index in range(2)
    ]
    test_db.add_all([*folders, *documents])
    test_db.commit()

    kb = _make_kb(16, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=16,
                limit=2,
                offset=1,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["total_available"] == 4
    assert payload["total_returned"] == 2
    assert payload["has_more"] is True
    assert [item["node_id"] for item in payload["items"]] == [
        f"folder:{folders[0].id}",
        f"document:{documents[1].id}",
    ]


@pytest.mark.asyncio
async def test_list_nodes_rejects_invalid_limit_and_bool_values(test_user):
    token = _set_external_user(test_user)
    try:
        invalid_recursive = await _call_tool(
            "wegent_kb_list_nodes",
            knowledge_base_id=1,
            recursive="false",
        )
        invalid_include_inactive = await _call_tool(
            "wegent_kb_list_nodes",
            knowledge_base_id=1,
            include_inactive=1,
        )
        invalid_limit = await _call_tool(
            "wegent_kb_list_nodes",
            knowledge_base_id=1,
            limit=knowledge_external.MAX_DIRECT_NODE_LIMIT + 1,
        )
    finally:
        _reset_external_user(token)

    assert invalid_recursive == {
        "error": "recursive must be a boolean",
        "code": "bad_request",
    }
    assert invalid_include_inactive == {
        "error": "include_inactive must be a boolean",
        "code": "bad_request",
    }
    assert invalid_limit == {
        "error": f"limit must be between 1 and {knowledge_external.MAX_DIRECT_NODE_LIMIT}",
        "code": "bad_request",
    }


@pytest.mark.asyncio
async def test_get_document_content_returns_parsed_text_payload(test_db, test_user):
    now = datetime(2026, 1, 3, 12, 0, 0)
    attachment = _make_attachment(
        test_user.id,
        name="doc.md",
        mime_type="text/markdown",
        file_extension=".md",
        extracted_text="hello external knowledge",
    )
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=21,
        attachment_id=attachment.id,
        name="doc.md",
        file_extension="md",
        file_size=23,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(21, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_get_document_content",
                document_id=document.id,
                offset=6,
                limit=8,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["document_id"] == document.id
    assert payload["node_id"] == f"document:{document.id}"
    assert payload["knowledge_base_id"] == 21
    assert payload["content"] == "external"
    assert payload["content_format"] == "text"
    assert payload["content_source"] == "parsed_attachment"
    assert payload["content_available"] is True
    assert payload["offset"] == 6
    assert payload["returned_length"] == 8
    assert payload["total_length"] == len("hello external knowledge")
    assert payload["has_more"] is True
    assert payload["index_status"] == DocumentIndexStatus.SUCCESS.value


@pytest.mark.asyncio
async def test_get_document_content_returns_empty_payload_when_text_unavailable(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 3, 12, 30, 0)
    attachment = _make_attachment(
        test_user.id,
        name="image.png",
        mime_type="image/png",
        file_extension=".png",
        extracted_text="",
    )
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=22,
        attachment_id=attachment.id,
        name="image.png",
        file_extension="png",
        file_size=23,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(22, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_get_document_content",
                document_id=document.id,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["content"] == ""
    assert payload["content_available"] is False
    assert payload["total_length"] == 0
    assert payload["has_more"] is False


@pytest.mark.asyncio
async def test_get_document_content_ignores_non_attachment_context(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 3, 12, 45, 0)
    context = SubtaskContext(
        subtask_id=0,
        user_id=test_user.id,
        context_type=ContextType.KNOWLEDGE_BASE.value,
        name="kb-context",
        status="ready",
        binary_data=b"",
        image_base64="",
        extracted_text="must not leak",
        text_length=len("must not leak"),
        type_data={},
    )
    test_db.add(context)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=25,
        attachment_id=context.id,
        name="doc.md",
        file_extension="md",
        file_size=12,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(25, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_get_document_content",
                document_id=document.id,
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["content"] == ""
    assert payload["content_available"] is False
    assert payload["total_length"] == 0


@pytest.mark.asyncio
async def test_get_document_content_rejects_invalid_arguments(test_user):
    token = _set_external_user(test_user)
    try:
        invalid_document = await _call_tool(
            "wegent_kb_get_document_content",
            document_id=0,
        )
        invalid_offset = await _call_tool(
            "wegent_kb_get_document_content",
            document_id=1,
            offset=-1,
        )
        invalid_limit = await _call_tool(
            "wegent_kb_get_document_content",
            document_id=1,
            limit=knowledge_external.MAX_DOCUMENT_READ_LIMIT + 1,
        )
    finally:
        _reset_external_user(token)

    assert invalid_document == {
        "error": "document_id must be a positive integer",
        "code": "bad_request",
    }
    assert invalid_offset == {
        "error": "offset must be greater than or equal to 0",
        "code": "bad_request",
    }
    assert invalid_limit == {
        "error": f"limit must be between 1 and {knowledge_external.MAX_DOCUMENT_READ_LIMIT}",
        "code": "bad_request",
    }


def test_document_file_url_uses_configured_api_prefix(monkeypatch):
    monkeypatch.setattr(knowledge_external.settings, "API_PREFIX", "/api")
    assert (
        knowledge_external._external_knowledge_document_file_url(123)
        == "/api/mcp/knowledge-external/documents/123/file"
    )

    monkeypatch.setattr(knowledge_external.settings, "API_PREFIX", "")
    assert (
        knowledge_external._external_knowledge_document_file_url(123)
        == "/mcp/knowledge-external/documents/123/file"
    )


def test_document_file_url_prefers_request_mount_path():
    token = mcp_server_module._external_knowledge_request_mount_path.set(
        "/custom/mcp/knowledge-external"
    )
    try:
        assert (
            knowledge_external._external_knowledge_document_file_url(123)
            == "/custom/mcp/knowledge-external/documents/123/file"
        )
    finally:
        mcp_server_module._external_knowledge_request_mount_path.reset(token)


@pytest.mark.asyncio
async def test_get_document_download_returns_short_lived_header_token(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 3, 13, 0, 0)
    attachment = _make_attachment(
        test_user.id,
        name="report.pdf",
        mime_type="application/pdf",
        file_extension=".pdf",
        file_size=321,
        storage_key="attachments/report.pdf",
        extracted_text="report",
    )
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=23,
        attachment_id=attachment.id,
        name="report.pdf",
        file_extension="pdf",
        file_size=321,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(23, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_get_document_download",
                document_id=document.id,
                disposition="inline",
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["document_id"] == document.id
    assert payload["node_id"] == f"document:{document.id}"
    assert payload["resource_url"] == (
        f"/api/mcp/knowledge-external/documents/{document.id}/file"
    )
    assert set(payload["headers"]) == {DOWNLOAD_TOKEN_HEADER}
    assert payload["expiration_seconds"] == 300
    assert payload["disposition"] == "inline"
    assert payload["mime_type"] == "application/pdf"
    assert payload["file_name"] == "report.pdf"
    assert payload["file_extension"] == "pdf"
    assert payload["file_size"] == 321
    assert payload["downloadable"] is True
    assert payload["previewable"] is True


@pytest.mark.asyncio
async def test_get_document_download_rejects_protected_knowledge_base(
    test_db: Session,
    test_user: User,
) -> None:
    now = datetime(2026, 1, 3, 13, 15, 0)
    attachment = _make_attachment(test_user.id, extracted_text="protected report")
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=25,
        attachment_id=attachment.id,
        name="protected-report.pdf",
        file_extension="pdf",
        file_size=123,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(25, test_user.id, "Protected KB", now)
    kb.json["spec"]["allowDocumentDownload"] = False
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_get_document_download",
                document_id=document.id,
                disposition="attachment",
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "Document download is disabled",
        "code": "DOCUMENT_DOWNLOAD_DISABLED",
    }


@pytest.mark.asyncio
async def test_get_document_download_allows_product_exempt_external_user(
    test_db: Session,
    test_user: User,
) -> None:
    now = datetime(2026, 1, 3, 13, 20, 0)
    attachment = _make_attachment(test_user.id, extracted_text="protected report")
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=26,
        attachment_id=attachment.id,
        name="protected-report.pdf",
        file_extension="pdf",
        file_size=123,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(26, test_user.id, "Protected KB", now)
    kb.json["spec"]["allowDocumentDownload"] = False
    external_user = ExternalKnowledgeUser(
        id=test_user.id,
        user_name=test_user.user_name,
        document_download_exempt=True,
    )
    token = _set_external_user(external_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_get_document_download",
                document_id=document.id,
                disposition="attachment",
            )
    finally:
        _reset_external_user(token)

    payload = result
    token_payload = verify_document_download_token(
        payload["headers"][DOWNLOAD_TOKEN_HEADER]
    )
    assert payload["downloadable"] is True
    assert token_payload is not None
    assert token_payload.document_download_exempt is True


@pytest.mark.asyncio
async def test_get_document_download_rejects_inline_for_non_previewable_file(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 3, 13, 30, 0)
    attachment = _make_attachment(
        test_user.id,
        name="sheet.xlsx",
        mime_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        file_extension=".xlsx",
        storage_key="attachments/sheet.xlsx",
        extracted_text="sheet",
    )
    test_db.add(attachment)
    test_db.flush()
    document = KnowledgeDocument(
        kind_id=24,
        attachment_id=attachment.id,
        name="sheet.xlsx",
        file_extension="xlsx",
        file_size=321,
        user_id=test_user.id,
        is_active=True,
        index_status=DocumentIndexStatus.SUCCESS,
        source_type="file",
        folder_id=0,
        created_at=now,
        updated_at=now,
    )
    test_db.add(document)
    test_db.commit()

    kb = _make_kb(24, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            inline_result = await _call_tool(
                "wegent_kb_get_document_download",
                document_id=document.id,
                disposition="inline",
            )
            attachment_result = await _call_tool(
                "wegent_kb_get_document_download",
                document_id=document.id,
                disposition="attachment",
            )
    finally:
        _reset_external_user(token)

    assert inline_result == {
        "error": "Document file is not previewable",
        "code": "unsupported_media_type",
    }
    assert attachment_result["downloadable"] is True


@pytest.mark.asyncio
async def test_list_nodes_recursive_attaches_disconnected_cycle_once(
    test_db,
    test_user,
):
    now = datetime(2026, 1, 4, 8, 0, 0)
    folder_a = KnowledgeFolder(
        kind_id=11,
        parent_id=0,
        name="A",
        created_at=now,
        updated_at=now,
    )
    folder_b = KnowledgeFolder(
        kind_id=11,
        parent_id=0,
        name="B",
        created_at=now + timedelta(minutes=1),
        updated_at=now,
    )
    test_db.add_all([folder_a, folder_b])
    test_db.flush()
    folder_a.parent_id = folder_b.id
    folder_b.parent_id = folder_a.id
    test_db.commit()

    kb = _make_kb(11, test_user.id, "KB", now)
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal", return_value=test_db),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
        ):
            result = await _call_tool(
                "wegent_kb_list_nodes",
                knowledge_base_id=11,
                recursive=True,
            )
    finally:
        _reset_external_user(token)

    payload = result
    all_node_ids = []

    def collect(nodes):
        for node in nodes:
            all_node_ids.append(node["node_id"])
            collect(node["children"])

    collect(payload["items"])
    assert len(all_node_ids) == len(set(all_node_ids))
    assert any(item["orphan"] for item in payload["items"])
    assert payload["warnings"]


@pytest.mark.asyncio
async def test_search_content_filters_inaccessible_and_invalid_knowledge_base_ids(
    test_user,
):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 5, 8, 0, 0))
    query_content = AsyncMock(
        return_value={
            "total": 1,
            "total_estimated_tokens": 5,
            "records": [
                {
                    "content": "payment flow",
                    "title": "Payment",
                    "score": 0.9,
                    "knowledge_base_id": 1,
                    "document_id": 9,
                }
            ],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                side_effect=[(kb, True), (None, False)],
            ),
            patch.object(knowledge_external, "_query_content", query_content),
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query=" payment ",
                knowledge_base_ids=[1, 999, -1],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["searched_knowledge_base_ids"] == [1]
    assert payload["ignored_knowledge_base_ids"] == [999, -1]
    assert payload["warnings"] == [knowledge_external.IGNORED_KNOWLEDGE_BASES_WARNING]
    assert payload["records"][0]["knowledge_base_name"] == "Payments"
    query_content.assert_awaited_once()


@pytest.mark.asyncio
async def test_search_content_rejects_missing_knowledge_base_ids(test_user):
    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "_query_content") as query_content:
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "knowledge_base_ids is required",
        "code": "bad_request",
    }
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_applies_search_rate_limit(test_user):
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(
                knowledge_external,
                "_search_rate_limit_status",
                return_value=ExternalMcpRateLimitStatus.LIMITED,
            ),
            patch.object(knowledge_external, "_query_content") as query_content,
        ):
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "Rate limit exceeded",
        "code": "rate_limited",
    }
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_fails_closed_when_rate_limit_unavailable(test_user):
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(
                knowledge_external,
                "_search_rate_limit_status",
                return_value=ExternalMcpRateLimitStatus.UNAVAILABLE,
            ),
            patch.object(knowledge_external, "_query_content") as query_content,
        ):
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "Rate limit service unavailable",
        "code": "rate_limit_unavailable",
    }
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_rejects_empty_knowledge_base_ids(test_user):
    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "_query_content") as query_content:
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[],
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "knowledge_base_ids must not be empty",
        "code": "bad_request",
    }
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_rejects_query_above_length_limit(test_user):
    token = _set_external_user(test_user)
    try:
        with patch.object(knowledge_external, "_query_content") as query_content:
            result = await _call_tool(
                "wegent_kb_search_content",
                query="x" * (knowledge_external.MAX_SEARCH_QUERY_LENGTH + 1),
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": f"query must be at most {knowledge_external.MAX_SEARCH_QUERY_LENGTH} characters",
        "code": "bad_request",
    }
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_rejects_too_many_unique_knowledge_base_ids(test_user):
    too_many_ids = list(range(1, knowledge_external.MAX_SEARCH_KNOWLEDGE_BASE_IDS + 2))

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
            ) as get_kb,
            patch.object(knowledge_external, "_query_content") as query_content,
        ):
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=too_many_ids,
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": f"knowledge_base_ids must contain at most {knowledge_external.MAX_SEARCH_KNOWLEDGE_BASE_IDS} items",
        "code": "bad_request",
    }
    get_kb.assert_not_called()
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_deduplicates_ids_before_enforcing_limit(test_user):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 5, 8, 0, 0))
    query_content = AsyncMock(
        return_value={
            "total": 0,
            "total_estimated_tokens": 0,
            "records": [],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ) as get_kb,
            patch.object(knowledge_external, "_query_content", query_content),
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1]
                * (knowledge_external.MAX_SEARCH_KNOWLEDGE_BASE_IDS + 1),
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["searched_knowledge_base_ids"] == [1]
    get_kb.assert_called_once()
    query_content.assert_awaited_once()


@pytest.mark.asyncio
async def test_search_content_returns_not_found_when_no_requested_kb_is_accessible(
    test_user,
):
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(None, False),
            ),
            patch.object(knowledge_external, "_query_content") as query_content,
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[999],
            )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "No accessible knowledge bases found",
        "code": "not_found",
    }
    query_content.assert_not_called()


@pytest.mark.asyncio
async def test_search_content_rejects_non_integer_max_results(test_user):
    token = _set_external_user(test_user)
    try:
        result = await _call_tool(
            "wegent_kb_search_content",
            query="payment",
            knowledge_base_ids=[1],
            max_results="10",
        )
    finally:
        _reset_external_user(token)

    assert result == {
        "error": "max_results must be an integer",
        "code": "bad_request",
    }


@pytest.mark.asyncio
async def test_search_content_reads_document_id_from_metadata(test_user):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 6, 8, 0, 0))
    query_content = AsyncMock(
        return_value={
            "total": 1,
            "total_estimated_tokens": 5,
            "records": [
                {
                    "content": "payment flow",
                    "title": "Payment",
                    "score": 0.9,
                    "knowledge_base_id": 1,
                    "metadata": {"document_id": 9},
                }
            ],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
            patch.object(knowledge_external, "_query_content", query_content),
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["records"][0]["document_id"] == 9


@pytest.mark.asyncio
async def test_search_content_reads_document_id_from_numeric_doc_ref(test_user):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 6, 8, 30, 0))
    query_content = AsyncMock(
        return_value={
            "total": 1,
            "total_estimated_tokens": 5,
            "records": [
                {
                    "content": "payment flow",
                    "title": "Payment",
                    "score": 0.9,
                    "knowledge_base_id": 1,
                    "metadata": {"doc_ref": "9"},
                }
            ],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
            patch.object(knowledge_external, "_query_content", query_content),
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["records"][0]["document_id"] == 9


@pytest.mark.asyncio
async def test_search_content_reads_document_id_from_prefixed_doc_ref(test_user):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 6, 8, 40, 0))
    query_content = AsyncMock(
        return_value={
            "total": 1,
            "total_estimated_tokens": 5,
            "records": [
                {
                    "content": "payment flow",
                    "title": "Payment",
                    "score": 0.9,
                    "knowledge_base_id": 1,
                    "metadata": {"doc_ref": "doc_9"},
                }
            ],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
            patch.object(knowledge_external, "_query_content", query_content),
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["records"][0]["document_id"] == 9


@pytest.mark.asyncio
async def test_search_content_ignores_non_numeric_doc_ref(test_user):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 6, 8, 45, 0))
    query_content = AsyncMock(
        return_value={
            "total": 1,
            "total_estimated_tokens": 5,
            "records": [
                {
                    "content": "payment flow",
                    "title": "Payment",
                    "score": 0.9,
                    "knowledge_base_id": 1,
                    "metadata": {"doc_ref": "doc_abc"},
                }
            ],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
            patch.object(knowledge_external, "_query_content", query_content),
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["records"][0]["document_id"] is None


@pytest.mark.asyncio
async def test_search_content_queries_the_gateway_by_reference(
    test_user,
):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 6, 8, 0, 0))
    runtime_spec = MagicMock()
    gateway = MagicMock()
    gateway.query = AsyncMock(
        return_value={
            "total": 0,
            "total_estimated_tokens": 0,
            "records": [],
        }
    )

    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal") as session_local,
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
            patch.object(knowledge_external, "get_rag_gateway", return_value=gateway),
            patch.object(
                knowledge_external.RagRuntimeResolver,
                "build_query_runtime_spec",
                return_value=runtime_spec,
            ) as build_spec,
        ):
            session_local.return_value = MagicMock()
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
            )
    finally:
        _reset_external_user(token)

    payload = result
    assert payload["searched_knowledge_base_ids"] == [1]
    build_spec.assert_called_once()
    assert build_spec.call_args.kwargs["db"] is session_local.return_value
    assert build_spec.call_args.kwargs["route_mode"] == "rag_retrieval"
    assert "knowledge_base_configs" not in build_spec.call_args.kwargs
    gateway.query.assert_awaited_once_with(runtime_spec, db=None)


@pytest.mark.asyncio
@pytest.mark.parametrize("deduplicate", [False, True])
async def test_search_content_forwards_document_mode_and_reports_returned_counts(
    test_user, deduplicate
):
    kb = _make_kb(1, test_user.id, "Payments", datetime(2026, 1, 6))
    query_content = AsyncMock(
        return_value={
            "total": 9,
            "records": [
                {"content": "one", "knowledge_base_id": 1, "document_id": 7},
                {"content": "two", "knowledge_base_id": 1, "document_id": 8},
                {"content": "unknown", "knowledge_base_id": 1},
            ],
        }
    )
    token = _set_external_user(test_user)
    try:
        with (
            patch.object(knowledge_external, "SessionLocal"),
            patch.object(
                knowledge_external.KnowledgeService,
                "get_knowledge_base",
                return_value=(kb, True),
            ),
            patch.object(knowledge_external, "_query_content", query_content),
            patch.object(
                knowledge_external.RagRuntimeResolver,
                "build_query_runtime_spec",
            ) as build_spec,
        ):
            result = await _call_tool(
                "wegent_kb_search_content",
                query="payment",
                knowledge_base_ids=[1],
                deduplicate_by_document=deduplicate,
            )
    finally:
        _reset_external_user(token)

    assert build_spec.call_args.kwargs["deduplicate_by_document"] is deduplicate
    assert result["total"] == 9
    assert result["total_returned"] == 3
    assert result["returned_document_count"] == 2
    assert result["deduplicate_by_document"] is deduplicate


@pytest.mark.asyncio
@pytest.mark.parametrize("value", ["true", 1, None])
async def test_search_content_rejects_non_boolean_document_mode(test_user, value):
    token = _set_external_user(test_user)
    try:
        result = await _call_tool(
            "wegent_kb_search_content",
            query="payment",
            knowledge_base_ids=[1],
            deduplicate_by_document=value,
        )
    finally:
        _reset_external_user(token)
    assert result == {
        "error": "deduplicate_by_document must be a boolean",
        "code": "bad_request",
    }


@pytest.mark.asyncio
async def test_query_content_executes_in_knowledge_runtime():
    runtime_spec = MagicMock()
    gateway = MagicMock()
    gateway.query = AsyncMock(return_value={"total": 1, "records": []})

    with patch.object(knowledge_external, "get_rag_gateway", return_value=gateway):
        result = await knowledge_external._query_content(runtime_spec)

    assert result == {"total": 1, "records": []}
    gateway.query.assert_awaited_once_with(runtime_spec, db=None)


@pytest.mark.asyncio
async def test_query_content_propagates_retryable_remote_error():
    runtime_spec = MagicMock()
    gateway = MagicMock()
    gateway.query = AsyncMock(
        side_effect=RemoteRagGatewayError(
            "knowledge runtime unavailable",
            retryable=True,
        )
    )

    with patch.object(knowledge_external, "get_rag_gateway", return_value=gateway):
        with pytest.raises(RemoteRagGatewayError):
            await knowledge_external._query_content(runtime_spec)

    gateway.query.assert_awaited_once_with(runtime_spec, db=None)
