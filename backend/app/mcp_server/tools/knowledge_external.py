# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""External MCP tools for trusted knowledge base integrations."""

import json
import logging
from dataclasses import dataclass
from functools import partial
from typing import Annotated, Any, Literal, Optional

from mcp.types import CallToolResult, TextContent
from pydantic import StrictBool, TypeAdapter
from starlette.concurrency import run_in_threadpool

from app.core.config import settings
from app.core.rate_limit import (
    ExternalMcpRateLimitStatus,
    check_external_mcp_dimension_rate_limit,
)
from app.db.session import SessionLocal
from app.mcp_server.server import (
    EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH,
    _external_knowledge_request_mount_path,
    _external_knowledge_request_user,
    external_knowledge_mcp_server,
)
from app.models.knowledge import KnowledgeFolder
from app.models.namespace import Namespace
from app.schemas.knowledge import ResourceScope
from app.schemas.knowledge_external import (
    ExternalDocumentContentResponse,
    ExternalDocumentDownloadResponse,
    ExternalKnowledgeNodeListResponse,
    ExternalKnowledgeSpace,
    ExternalKnowledgeSpaceListResponse,
    ExternalSearchContentRecord,
    ExternalSearchContentResponse,
)
from app.services.knowledge.catalog import (
    KnowledgeCatalogFilters,
    KnowledgeCategory,
    get_document_counts,
)
from app.services.knowledge.document_download_policy import is_original_download_allowed
from app.services.knowledge.document_text_sources import (
    DocumentTextSources,
    load_document_text_sources,
)
from app.services.knowledge.external_creator import resolve_external_knowledge_creators
from app.services.knowledge.external_document_access import (
    DOCUMENT_DOWNLOAD_TOKEN_EXPIRES_SECONDS,
    DOWNLOAD_TOKEN_HEADER,
    ExternalDocumentAccessError,
    create_document_download_token,
    get_document_access_or_raise,
    get_document_file_or_raise,
    normalize_disposition,
)
from app.services.knowledge.external_nodes import (
    ExternalKnowledgeInputError,
    count_nodes,
    list_direct_nodes,
    list_recursive_nodes,
)
from app.services.knowledge.knowledge_service import (
    KnowledgeService,
)
from app.services.knowledge.namespace_utils import (
    NamespaceLevel,
    classify_namespace_level,
    load_active_namespace_map,
)
from app.services.knowledge.orchestrator import MAX_DOCUMENT_READ_LIMIT
from app.services.rag.document_id_utils import extract_document_id
from app.services.rag.gateway_factory import get_rag_gateway
from app.services.rag.reporting import report_retrieval_request
from app.services.rag.runtime_resolver import RagRuntimeResolver
from app.services.rag.runtime_specs import QueryRuntimeSpec

logger = logging.getLogger(__name__)

MAX_SEARCH_RESULTS = 50
MAX_SEARCH_QUERY_LENGTH = 2000
MAX_SEARCH_KNOWLEDGE_BASE_IDS = 100
DEFAULT_KNOWLEDGE_BASE_LIST_LIMIT = 50
MAX_KNOWLEDGE_BASE_LIST_LIMIT = 100
MAX_KNOWLEDGE_BASE_OWNER_USER_IDS = 100
DEFAULT_DIRECT_NODE_LIMIT = 100
MAX_DIRECT_NODE_LIMIT = 500
INTERNAL_ERROR_MESSAGE = "Internal error"
IGNORED_KNOWLEDGE_BASES_WARNING = (
    "Some requested knowledge_base_ids were ignored because they are not accessible"
)
DOCUMENT_CONTENT_FORMAT = "text"
DOCUMENT_CONTENT_SOURCE = "parsed_attachment"
ExternalToolResult = Annotated[CallToolResult, dict[str, Any]]
_JSON_OBJECT_ADAPTER = TypeAdapter(dict[str, Any])


@dataclass(frozen=True)
class SearchPreparation:
    """Pure search state prepared in a worker thread."""

    runtime_spec: QueryRuntimeSpec
    target_ids: list[int]
    ignored_knowledge_base_ids: list[int]
    warnings: list[str]
    kb_name_map: dict[int, str]


@dataclass(frozen=True)
class KnowledgeBaseListPreparation:
    """Validated and normalized knowledge base list parameters."""

    filters: KnowledgeCatalogFilters


def _normalize_url_path(path: str) -> str:
    normalized = (path or "").strip()
    if not normalized:
        return ""
    if not normalized.startswith("/"):
        normalized = f"/{normalized}"
    return normalized.rstrip("/")


def _external_knowledge_document_file_url(document_id: int) -> str:
    current_mount_path = _external_knowledge_request_mount_path.get()
    mount_path = current_mount_path or (
        f"{_normalize_url_path(settings.API_PREFIX)}{EXTERNAL_KNOWLEDGE_MCP_MOUNT_PATH}"
    )
    return f"{mount_path}/documents/{document_id}/file"


def _get_external_user():
    return _external_knowledge_request_user.get()


def _json_error(message: str, code: str = "bad_request") -> dict[str, Any]:
    return {"error": message, "code": code}


def _format_tool_response(
    payload: dict[str, Any], response_format: Literal["legacy", "structured"]
) -> CallToolResult:
    """Keep legacy JSON text while allowing clients to opt into business objects."""
    # Business errors used json.dumps; successful models used model_dump_json.
    text = (
        json.dumps(payload, ensure_ascii=False)
        if "error" in payload
        else _JSON_OBJECT_ADAPTER.dump_json(payload).decode("utf-8")
    )
    return CallToolResult(
        content=[TextContent(type="text", text=text)],
        structuredContent=(
            payload if response_format == "structured" else {"result": text}
        ),
    )


def _is_int(value) -> bool:
    return type(value) is int


def _is_bool(value) -> bool:
    return type(value) is bool


def _document_index_status(document) -> Optional[str]:
    if document.index_status is None:
        return None
    return (
        document.index_status.value
        if hasattr(document.index_status, "value")
        else str(document.index_status)
    )


def _validate_document_id(document_id) -> Optional[str]:
    if not _is_int(document_id):
        return "document_id must be an integer"
    if document_id <= 0:
        return "document_id must be a positive integer"
    return None


def _validate_document_read_paging(offset, limit) -> Optional[str]:
    if not _is_int(offset):
        return "offset must be an integer"
    if not _is_int(limit):
        return "limit must be an integer"
    if offset < 0:
        return "offset must be greater than or equal to 0"
    if limit < 1 or limit > MAX_DOCUMENT_READ_LIMIT:
        return f"limit must be between 1 and {MAX_DOCUMENT_READ_LIMIT}"
    return None


def _validate_owner_user_ids(owner_user_ids) -> Optional[str]:
    if owner_user_ids is None:
        return None
    if not isinstance(owner_user_ids, list):
        return "owner_user_ids must be a list of integers"
    if len(owner_user_ids) > MAX_KNOWLEDGE_BASE_OWNER_USER_IDS:
        return (
            f"owner_user_ids must contain at most "
            f"{MAX_KNOWLEDGE_BASE_OWNER_USER_IDS} items"
        )
    if any(not _is_int(owner_user_id) for owner_user_id in owner_user_ids):
        return "owner_user_ids must be a list of integers"
    return None


def validate_knowledge_base_list_params(
    *,
    scope: str,
    group_name: Optional[str],
    query: Optional[str],
    owner_user_ids: Optional[list[int]],
    limit: int,
    offset: int,
    category: KnowledgeCategory = "all",
    include_code: bool = True,
    space_level: NamespaceLevel | None = None,
    space_namespace: str | None = None,
    name_only: bool = False,
) -> tuple[Optional[KnowledgeBaseListPreparation], Optional[str]]:
    """Validate and normalize list-knowledge-bases tool parameters."""
    if not isinstance(scope, str):
        return None, "scope must be a string"
    if group_name is not None and not isinstance(group_name, str):
        return None, "group_name must be a string"
    if query is not None and not isinstance(query, str):
        return None, "query must be a string"
    if not isinstance(name_only, bool):
        return None, "name_only must be a boolean"
    owner_user_ids_error = _validate_owner_user_ids(owner_user_ids)
    if owner_user_ids_error:
        return None, owner_user_ids_error
    if not _is_int(limit):
        return None, "limit must be an integer"
    if not _is_int(offset):
        return None, "offset must be an integer"
    if limit < 1 or limit > MAX_KNOWLEDGE_BASE_LIST_LIMIT:
        return None, f"limit must be between 1 and {MAX_KNOWLEDGE_BASE_LIST_LIMIT}"
    if offset < 0:
        return None, "offset must be greater than or equal to 0"

    try:
        scope_enum = ResourceScope(scope.strip())
    except ValueError:
        return None, "Invalid scope"
    normalized_group_name = (group_name or "").strip() or None
    if scope_enum == ResourceScope.GROUP and not normalized_group_name:
        return None, "group_name is required when scope is group"
    normalized_keyword = (query or "").strip() or None
    normalized_owner_user_ids = tuple(dict.fromkeys(owner_user_ids or []))

    return (
        KnowledgeBaseListPreparation(
            filters=KnowledgeCatalogFilters(
                scope=scope_enum,
                group_name=normalized_group_name,
                keyword=normalized_keyword,
                match_description=not name_only,
                owner_user_ids=normalized_owner_user_ids,
                category=category,
                include_code=include_code,
                space_level=space_level,
                space_namespace=(space_namespace or "").strip() or None,
                limit=limit,
                offset=offset,
            ),
        ),
        None,
    )


def _search_rate_limit_status(user_id: int) -> ExternalMcpRateLimitStatus:
    if not settings.EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_ENABLED:
        return ExternalMcpRateLimitStatus.ALLOWED
    return check_external_mcp_dimension_rate_limit(
        dimensions=[f"user:{user_id}"],
        namespace="search",
        limit=settings.EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_REQUESTS,
        window_seconds=settings.EXTERNAL_KNOWLEDGE_MCP_SEARCH_RATE_LIMIT_WINDOW_SECONDS,
    )


def _resolve_external_namespace_fields(
    *,
    kb,
    namespace_map: dict[str, Namespace],
) -> tuple[NamespaceLevel, str]:
    namespace = namespace_map.get(kb.namespace)
    namespace_level = classify_namespace_level(kb.namespace, namespace)

    if namespace_level == "personal":
        return namespace_level, "personal"

    display_name = (
        (namespace.display_name or namespace.name) if namespace else kb.namespace
    )
    return namespace_level, display_name


def _list_knowledge_bases_sync(
    *,
    user_id: int,
    filters: KnowledgeCatalogFilters,
) -> dict[str, Any]:
    db = SessionLocal()
    try:
        page_kbs, total = KnowledgeService.list_external_knowledge_bases(
            db,
            user_id=user_id,
            filters=filters,
        )
        counts = get_document_counts(db, [kb.id for kb in page_kbs])
        creator_map = resolve_external_knowledge_creators(
            db,
            [kb.user_id for kb in page_kbs],
        )
        namespace_map = load_active_namespace_map(
            db,
            [kb.namespace for kb in page_kbs],
        )
        items = []
        for kb in page_kbs:
            spec = kb.json.get("spec", {}) or {}
            namespace_level, namespace_display_name = (
                _resolve_external_namespace_fields(
                    kb=kb,
                    namespace_map=namespace_map,
                )
            )
            items.append(
                ExternalKnowledgeSpace(
                    knowledge_base_id=kb.id,
                    knowledge_base_name=spec.get("name", ""),
                    description=spec.get("description") or None,
                    namespace=kb.namespace,
                    namespace_level=namespace_level,
                    namespace_display_name=namespace_display_name,
                    owner_user_id=kb.user_id,
                    creator=creator_map.get(kb.user_id),
                    document_count=counts.get(kb.id, 0),
                    created_at=kb.created_at,
                    updated_at=kb.updated_at,
                )
            )

        return ExternalKnowledgeSpaceListResponse(
            total=total,
            total_returned=len(items),
            has_more=filters.offset + len(items) < total,
            limit=filters.limit,
            offset=filters.offset,
            items=items,
        ).model_dump(mode="json")
    except Exception as exc:
        logger.exception("wegent_kb_list_knowledge_bases failed: %s", exc)
        return _json_error(INTERNAL_ERROR_MESSAGE, "internal_error")
    finally:
        db.close()


def _list_nodes_sync(
    *,
    user_id: int,
    knowledge_base_id: int,
    folder_id: int,
    recursive: bool,
    include_inactive: bool,
    limit: int,
    offset: int,
    document_download_exempt: bool = False,
) -> dict[str, Any]:
    db = SessionLocal()
    try:
        kb, has_access = KnowledgeService.get_knowledge_base(
            db, knowledge_base_id, user_id
        )
        if not kb:
            return _json_error("Knowledge base not found", "not_found")
        if not has_access:
            return _json_error("Access denied to knowledge base", "forbidden")

        original_download_allowed = (
            document_download_exempt or is_original_download_allowed(db, kb)
        )

        if folder_id != 0:
            folder = (
                db.query(KnowledgeFolder)
                .filter(
                    KnowledgeFolder.id == folder_id,
                    KnowledgeFolder.kind_id == knowledge_base_id,
                )
                .first()
            )
            if not folder:
                return _json_error("Folder not found in knowledge base", "not_found")

        warnings: list[str] = []
        if recursive:
            items, warnings = list_recursive_nodes(
                db,
                knowledge_base_id=knowledge_base_id,
                folder_id=folder_id,
                include_inactive=include_inactive,
                original_download_allowed=original_download_allowed,
            )
            total_returned = count_nodes(items)
            total_available = total_returned
            has_more = False
        else:
            direct_nodes = list_direct_nodes(
                db,
                knowledge_base_id=knowledge_base_id,
                folder_id=folder_id,
                include_inactive=include_inactive,
                limit=limit,
                offset=offset,
                original_download_allowed=original_download_allowed,
            )
            items = direct_nodes.items
            total_available = direct_nodes.total_available
            has_more = direct_nodes.has_more
            total_returned = len(items)

        spec = kb.json.get("spec", {}) or {}
        return ExternalKnowledgeNodeListResponse(
            knowledge_base_id=knowledge_base_id,
            knowledge_base_name=spec.get("name", ""),
            folder_id=folder_id,
            recursive=recursive,
            total_returned=total_returned,
            total_available=total_available,
            has_more=has_more,
            items=items,
            warnings=warnings,
        ).model_dump(mode="json")
    except ExternalKnowledgeInputError as exc:
        return _json_error(str(exc), exc.code)
    except Exception as exc:
        logger.exception("wegent_kb_list_nodes failed: %s", exc)
        return _json_error(INTERNAL_ERROR_MESSAGE, "internal_error")
    finally:
        db.close()


def _get_document_content_sync(
    *,
    user_id: int,
    document_id: int,
    offset: int,
    limit: int,
) -> dict[str, Any]:
    from app.services.knowledge.read_reporting import (
        report_read,
        suppressed_read_events,
    )

    db = SessionLocal()
    event_result = {"id": document_id, "error_code": "DOCUMENT_READ_FAILED"}
    suppression = suppressed_read_events.set(True)
    try:
        access = get_document_access_or_raise(
            db,
            user_id=user_id,
            document_id=document_id,
        )
        sources = load_document_text_sources(db, [access.document]).get(
            document_id, DocumentTextSources()
        )
        full_content = sources.select_text() or ""
        total_length = len(full_content)
        actual_offset = min(offset, total_length)
        content = full_content[actual_offset : actual_offset + limit]
        returned_length = len(content)

        response = ExternalDocumentContentResponse(
            document_id=document_id,
            node_id=f"document:{document_id}",
            knowledge_base_id=access.knowledge_base_id,
            name=access.document.name,
            content=content,
            content_format=DOCUMENT_CONTENT_FORMAT,
            content_source=DOCUMENT_CONTENT_SOURCE,
            content_available=total_length > 0,
            offset=actual_offset,
            returned_length=returned_length,
            total_length=total_length,
            has_more=actual_offset + returned_length < total_length,
            index_status=_document_index_status(access.document),
        ).model_dump(mode="json")
        event_result = {
            **response,
            "id": document_id,
            "kb_id": access.knowledge_base_id,
        }
        return response
    except ExternalDocumentAccessError as exc:
        return _json_error(str(exc), exc.code)
    except Exception as exc:
        logger.exception("wegent_kb_get_document_content failed: %s", exc)
        return _json_error(INTERNAL_ERROR_MESSAGE, "internal_error")
    finally:
        suppressed_read_events.reset(suppression)
        try:
            report_read(
                event_result,
                user_id=user_id,
                actor_user_id=user_id,
                subtask_id=None,
                entrypoint="mcp",
            )
        except Exception:
            logger.debug("Failed to report MCP document read", exc_info=True)
        db.close()


def _get_document_download_sync(
    *,
    user_id: int,
    document_id: int,
    disposition: str,
    resource_url: str,
    document_download_exempt: bool = False,
) -> dict[str, Any]:
    db = SessionLocal()
    try:
        access = get_document_file_or_raise(
            db,
            user_id=user_id,
            document_id=document_id,
            disposition=disposition,
            document_download_exempt=document_download_exempt,
        )

        token = create_document_download_token(
            user_id=user_id,
            document_id=document_id,
            disposition=disposition,
            document_download_exempt=document_download_exempt,
        )
        return ExternalDocumentDownloadResponse(
            document_id=document_id,
            node_id=f"document:{document_id}",
            knowledge_base_id=access.knowledge_base_id,
            resource_url=resource_url,
            headers={DOWNLOAD_TOKEN_HEADER: token},
            expiration_seconds=DOCUMENT_DOWNLOAD_TOKEN_EXPIRES_SECONDS,
            disposition=disposition,
            mime_type=access.mime_type or "application/octet-stream",
            file_name=access.file_name,
            file_extension=access.file_extension,
            file_size=access.file_size,
            downloadable=access.downloadable,
            previewable=access.previewable,
        ).model_dump(mode="json")
    except ExternalDocumentAccessError as exc:
        return _json_error(str(exc), exc.code)
    except Exception as exc:
        logger.exception("wegent_kb_get_document_download failed: %s", exc)
        return _json_error(INTERNAL_ERROR_MESSAGE, "internal_error")
    finally:
        db.close()


class SearchPreparationError(Exception):
    def __init__(self, message: str, code: str) -> None:
        super().__init__(message)
        self.code = code


def _prepare_search_content_sync(
    *,
    user_id: int,
    user_name: str,
    query: str,
    requested_ids: list[int],
    max_results: int,
    deduplicate_by_document: bool = False,
) -> SearchPreparation:
    search_rate_limit_status = _search_rate_limit_status(user_id)
    if search_rate_limit_status == ExternalMcpRateLimitStatus.LIMITED:
        raise SearchPreparationError("Rate limit exceeded", "rate_limited")
    if search_rate_limit_status == ExternalMcpRateLimitStatus.UNAVAILABLE:
        raise SearchPreparationError(
            "Rate limit service unavailable",
            "rate_limit_unavailable",
        )

    db = SessionLocal()
    try:
        ignored_knowledge_base_ids: list[int] = []
        warnings: list[str] = []
        target_ids = []
        kb_name_map = {}
        for requested_knowledge_base_id in requested_ids:
            if requested_knowledge_base_id <= 0:
                ignored_knowledge_base_ids.append(requested_knowledge_base_id)
                continue

            kb, has_access = KnowledgeService.get_knowledge_base(
                db, requested_knowledge_base_id, user_id
            )
            if kb and has_access:
                spec = kb.json.get("spec", {}) or {}
                target_ids.append(kb.id)
                kb_name_map[kb.id] = spec.get("name", "")
            else:
                ignored_knowledge_base_ids.append(requested_knowledge_base_id)

        if ignored_knowledge_base_ids:
            warnings.append(IGNORED_KNOWLEDGE_BASES_WARNING)

        if not target_ids:
            raise SearchPreparationError(
                "No accessible knowledge bases found", "not_found"
            )

        runtime_resolver = RagRuntimeResolver()
        runtime_spec = runtime_resolver.build_query_runtime_spec(
            db=db,
            knowledge_base_ids=target_ids,
            query=query,
            max_results=max_results,
            deduplicate_by_document=deduplicate_by_document,
            route_mode="rag_retrieval",
            user_id=user_id,
            user_name=user_name,
        )
        return SearchPreparation(
            runtime_spec=runtime_spec,
            target_ids=target_ids,
            ignored_knowledge_base_ids=ignored_knowledge_base_ids,
            warnings=warnings,
            kb_name_map=kb_name_map,
        )
    finally:
        db.close()


async def _query_content(runtime_spec: QueryRuntimeSpec) -> dict:
    gateway = get_rag_gateway()
    return await gateway.query(runtime_spec, db=None)


@external_knowledge_mcp_server.tool()
async def wegent_kb_list_knowledge_bases(
    scope: str = "all",
    group_name: Optional[str] = None,
    query: Optional[str] = None,
    owner_user_ids: Optional[list[int]] = None,
    limit: int = DEFAULT_KNOWLEDGE_BASE_LIST_LIMIT,
    offset: int = 0,
    response_format: Literal["legacy", "structured"] = "legacy",
    category: KnowledgeCategory = "all",
    include_code: bool = True,
    space_level: NamespaceLevel | None = None,
    space_namespace: str | None = None,
    name_only: bool = False,
) -> ExternalToolResult:
    """List visible knowledge bases by name or description, or by name only."""
    format_response = partial(_format_tool_response, response_format=response_format)
    user = _get_external_user()
    if not user:
        return format_response(_json_error("Authentication required", "unauthorized"))

    params, error = validate_knowledge_base_list_params(
        scope=scope,
        group_name=group_name,
        query=query,
        owner_user_ids=owner_user_ids,
        limit=limit,
        offset=offset,
        category=category,
        include_code=include_code,
        space_level=space_level,
        space_namespace=space_namespace,
        name_only=name_only,
    )
    if error:
        return format_response(_json_error(error))
    assert params is not None

    return format_response(
        await run_in_threadpool(
            partial(
                _list_knowledge_bases_sync,
                user_id=user.id,
                filters=params.filters,
            )
        )
    )


@external_knowledge_mcp_server.tool()
async def wegent_kb_list_nodes(
    knowledge_base_id: int,
    folder_id: int = 0,
    recursive: bool = False,
    include_inactive: bool = True,
    limit: int = DEFAULT_DIRECT_NODE_LIMIT,
    offset: int = 0,
    response_format: Literal["legacy", "structured"] = "legacy",
) -> ExternalToolResult:
    """List folders and documents with their stored short summaries."""
    format_response = partial(_format_tool_response, response_format=response_format)
    user = _get_external_user()
    if not user:
        return format_response(_json_error("Authentication required", "unauthorized"))
    if not _is_int(knowledge_base_id):
        return format_response(_json_error("knowledge_base_id must be an integer"))
    if not _is_int(folder_id):
        return format_response(_json_error("folder_id must be an integer"))
    if not _is_bool(recursive):
        return format_response(_json_error("recursive must be a boolean"))
    if not _is_bool(include_inactive):
        return format_response(_json_error("include_inactive must be a boolean"))
    if not _is_int(limit):
        return format_response(_json_error("limit must be an integer"))
    if not _is_int(offset):
        return format_response(_json_error("offset must be an integer"))
    if knowledge_base_id <= 0:
        return format_response(_json_error("knowledge_base_id is required"))
    if folder_id < 0:
        return format_response(
            _json_error("folder_id must be greater than or equal to 0")
        )
    if limit < 1 or limit > MAX_DIRECT_NODE_LIMIT:
        return format_response(
            _json_error(f"limit must be between 1 and {MAX_DIRECT_NODE_LIMIT}")
        )
    if offset < 0:
        return format_response(_json_error("offset must be greater than or equal to 0"))

    return format_response(
        await run_in_threadpool(
            partial(
                _list_nodes_sync,
                user_id=user.id,
                knowledge_base_id=knowledge_base_id,
                folder_id=folder_id,
                recursive=recursive,
                include_inactive=include_inactive,
                limit=limit,
                offset=offset,
                document_download_exempt=getattr(
                    user, "document_download_exempt", False
                ),
            )
        )
    )


@external_knowledge_mcp_server.tool()
async def wegent_kb_get_document_content(
    document_id: int,
    offset: int = 0,
    limit: int = MAX_DOCUMENT_READ_LIMIT,
    response_format: Literal["legacy", "structured"] = "legacy",
) -> ExternalToolResult:
    """Read parsed text content for an accessible knowledge document."""
    format_response = partial(_format_tool_response, response_format=response_format)
    user = _get_external_user()
    if not user:
        return format_response(_json_error("Authentication required", "unauthorized"))

    validation_error = _validate_document_id(document_id)
    if validation_error:
        return format_response(_json_error(validation_error))
    validation_error = _validate_document_read_paging(offset, limit)
    if validation_error:
        return format_response(_json_error(validation_error))

    return format_response(
        await run_in_threadpool(
            partial(
                _get_document_content_sync,
                user_id=user.id,
                document_id=document_id,
                offset=offset,
                limit=limit,
            )
        )
    )


@external_knowledge_mcp_server.tool()
async def wegent_kb_get_document_download(
    document_id: int,
    disposition: str = "inline",
    response_format: Literal["legacy", "structured"] = "legacy",
) -> ExternalToolResult:
    """Get a short-lived original file download credential for a document."""
    format_response = partial(_format_tool_response, response_format=response_format)
    user = _get_external_user()
    if not user:
        return format_response(_json_error("Authentication required", "unauthorized"))

    validation_error = _validate_document_id(document_id)
    if validation_error:
        return format_response(_json_error(validation_error))

    try:
        normalized_disposition = normalize_disposition(disposition)
    except ExternalDocumentAccessError as exc:
        return format_response(_json_error(str(exc), exc.code))

    resource_url = _external_knowledge_document_file_url(document_id)
    return format_response(
        await run_in_threadpool(
            partial(
                _get_document_download_sync,
                user_id=user.id,
                document_id=document_id,
                disposition=normalized_disposition,
                resource_url=resource_url,
                document_download_exempt=getattr(
                    user, "document_download_exempt", False
                ),
            )
        )
    )


@external_knowledge_mcp_server.tool()
async def wegent_kb_search_content(
    query: str,
    knowledge_base_ids: Optional[list[int]] = None,
    max_results: int = 10,
    deduplicate_by_document: StrictBool = False,
    response_format: Literal["legacy", "structured"] = "legacy",
) -> ExternalToolResult:
    """Search content, optionally returning one top-ranked hit per document."""
    format_response = partial(_format_tool_response, response_format=response_format)
    user = _get_external_user()
    if not user:
        return format_response(_json_error("Authentication required", "unauthorized"))

    if not isinstance(query, str):
        return format_response(_json_error("query must be a string"))
    normalized_query = query.strip()
    if not normalized_query:
        return format_response(_json_error("query must not be empty"))
    if len(normalized_query) > MAX_SEARCH_QUERY_LENGTH:
        return format_response(
            _json_error(f"query must be at most {MAX_SEARCH_QUERY_LENGTH} characters")
        )
    if not _is_int(max_results):
        return format_response(_json_error("max_results must be an integer"))
    if max_results < 1 or max_results > MAX_SEARCH_RESULTS:
        return format_response(
            _json_error(f"max_results must be between 1 and {MAX_SEARCH_RESULTS}")
        )
    if not _is_bool(deduplicate_by_document):
        return format_response(_json_error("deduplicate_by_document must be a boolean"))
    if knowledge_base_ids is None:
        return format_response(_json_error("knowledge_base_ids is required"))
    if not isinstance(knowledge_base_ids, list):
        return format_response(
            _json_error("knowledge_base_ids must be a list of integers")
        )
    if any(not _is_int(knowledge_base_id) for knowledge_base_id in knowledge_base_ids):
        return format_response(
            _json_error("knowledge_base_ids must contain only integers")
        )
    requested_ids = list(dict.fromkeys(knowledge_base_ids))
    if not requested_ids:
        return format_response(_json_error("knowledge_base_ids must not be empty"))
    if len(requested_ids) > MAX_SEARCH_KNOWLEDGE_BASE_IDS:
        return format_response(
            _json_error(
                f"knowledge_base_ids must contain at most {MAX_SEARCH_KNOWLEDGE_BASE_IDS} items"
            )
        )

    effective_ids: list[int] = []
    response_payload: dict[str, Any]

    async def execute_search() -> dict:
        nonlocal response_payload
        preparation = await run_in_threadpool(
            partial(
                _prepare_search_content_sync,
                user_id=user.id,
                user_name=user.user_name,
                query=normalized_query,
                requested_ids=requested_ids,
                max_results=max_results,
                deduplicate_by_document=deduplicate_by_document,
            )
        )
        effective_ids.extend(preparation.target_ids)
        result = await _query_content(preparation.runtime_spec)

        records = []
        for item in result.get("records", []):
            kb_id = item.get("knowledge_base_id")
            records.append(
                ExternalSearchContentRecord(
                    content=item.get("content", ""),
                    title=item.get("title", ""),
                    score=item.get("score"),
                    knowledge_base_id=kb_id,
                    knowledge_base_name=(
                        preparation.kb_name_map.get(kb_id)
                        if kb_id is not None
                        else None
                    ),
                    document_id=extract_document_id(item),
                )
            )

        response_payload = ExternalSearchContentResponse(
            query=normalized_query,
            total=result.get("total", len(records)),
            total_returned=len(records),
            returned_document_count=len(
                {
                    (record.knowledge_base_id, record.document_id)
                    for record in records
                    if record.document_id is not None
                }
            ),
            deduplicate_by_document=deduplicate_by_document,
            total_estimated_tokens=result.get("total_estimated_tokens", 0),
            searched_knowledge_base_ids=preparation.target_ids,
            ignored_knowledge_base_ids=preparation.ignored_knowledge_base_ids,
            warnings=preparation.warnings,
            records=records,
        ).model_dump(mode="json")
        return result

    try:
        await report_retrieval_request(
            entrypoint="mcp",
            client_surface="mcp",
            requested_kb_ids=requested_ids,
            effective_kb_ids=effective_ids,
            route_mode="rag_retrieval",
            actor_user_id=user.id,
            execute=execute_search,
        )
        return format_response(response_payload)
    except SearchPreparationError as exc:
        return format_response(_json_error(str(exc), exc.code))
    except Exception as exc:
        logger.exception("wegent_kb_search_content failed: %s", exc)
        return format_response(_json_error(INTERNAL_ERROR_MESSAGE, "internal_error"))
