# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Independent MCP tools for Knowledge Base operations.

This module provides MCP tool implementations that use the KnowledgeOrchestrator
service layer, supporting complete business workflows with Celery-based async
task scheduling.

These tools are registered with the MCP server and exposed to AI agents for
managing knowledge bases and documents.

Tools are declared using @mcp_tool decorator which provides:
- Automatic parameter schema extraction
- token_info auto-injection from MCP context
- Custom name/description support
- Parameter filtering (token_info is hidden from MCP schema)
"""

import asyncio
import logging
from typing import Any, Dict, Optional
from uuid import uuid4

from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.db.session import SessionLocal
from app.mcp_server.auth import TaskTokenInfo
from app.mcp_server.tools.decorator import build_mcp_tools_dict, mcp_tool
from app.models.user import User
from app.services.knowledge.dingtalk_auto_sync import is_copy_sync_enabled
from app.services.knowledge.dingtalk_import import dingtalk_document_import_service
from app.services.knowledge.external_document_providers import (
    ExternalDocumentFetchError,
    ExternalDocumentImportError,
)
from app.services.knowledge.knowledge_service import KnowledgeService
from app.services.knowledge.orchestrator import (
    DEFAULT_KNOWLEDGE_LIST_LIMIT,
    MAX_DOCUMENT_READ_LIMIT,
    MAX_KNOWLEDGE_LIST_LIMIT,
    knowledge_orchestrator,
)
from shared.models import SearchHints
from shared.telemetry.decorators import trace_async, trace_sync

logger = logging.getLogger(__name__)


def _get_user_from_token(db: Session, token_info: TaskTokenInfo) -> Optional[User]:
    """Resolve personal catalog and write authority."""
    if token_info.project_group_execution:
        return None
    return db.query(User).filter(User.id == token_info.user_id).first()


def _can_read_base(token_info: TaskTokenInfo, knowledge_base_id: int) -> bool:
    return not token_info.project_group_execution or knowledge_base_id in getattr(
        token_info, "project_knowledge_base_ids", ()
    )


def _get_read_user_for_knowledge_base(
    db: Session,
    token_info: TaskTokenInfo,
    knowledge_base_id: int,
) -> Optional[User]:
    """Resolve the effective reader for a knowledge base."""
    if not _can_read_base(token_info, knowledge_base_id):
        return None
    return KnowledgeService.resolve_read_user_for_knowledge_base(
        db,
        user_id=token_info.user_id,
        task_id=token_info.task_id,
        knowledge_base_id=knowledge_base_id,
    )


@mcp_tool(
    name="wegent_kb_search_knowledge_base",
    description="Search documents in a knowledge base using RAG retrieval. Returns relevant chunks with source references. The knowledge base must have a retriever configured.",
    server="knowledge",
    param_descriptions={
        "knowledge_base_id": "Knowledge base ID to search",
        "query": "Search query text",
        "search_hints": "Optional query plan. Allowed fields only: semantic_query (string), keywords (string array), and phrases (string array of exact multi-word matches).",
        "max_results": "Maximum number of results to return (default: 10, max: 50)",
        "document_ids": "Optional list of document IDs to restrict search scope",
        "folder_ids": "Optional list of folder IDs to restrict search scope",
        "include_subfolders": "Whether folder_ids include descendant folders",
    },
)
@trace_async(span_name="knowledge.search", tracer_name="backend.mcp")
async def search_knowledge_base(
    token_info: TaskTokenInfo,
    knowledge_base_id: int,
    query: str,
    search_hints: Optional[SearchHints] = None,
    max_results: int = 10,
    document_ids: Optional[list[int]] = None,
    folder_ids: Optional[list[int]] = None,
    include_subfolders: bool = True,
) -> Dict[str, Any]:
    """
    Search knowledge base using RAG retrieval.

    Args:
        token_info: Task token information containing user context
        knowledge_base_id: Knowledge base ID to search
        query: Search query text
        max_results: Maximum number of results (default: 10, max: 50)
        document_ids: Optional document IDs to filter search scope
        folder_ids: Optional folder IDs to filter search scope
        include_subfolders: Whether folder_ids include descendant folders

    Returns:
        Dict with search results including chunks and sources
    """

    # Validate knowledge_base_id is a positive integer
    if not isinstance(knowledge_base_id, int) or knowledge_base_id <= 0:
        return {
            "error": f"Invalid knowledge_base_id: {knowledge_base_id}. Must be a positive integer.",
            "query": query,
            "chunks": [],
            "sources": [],
            "total": 0,
        }

    if not _can_read_base(token_info, knowledge_base_id):
        return {
            "error": "Knowledge base unavailable",
            "chunks": [],
            "sources": [],
            "total": 0,
        }
    if search_hints is not None:
        try:
            search_hints = SearchHints.model_validate(search_hints)
        except ValidationError as exc:
            return {
                "error": f"Invalid search_hints: {exc}",
                "query": query,
                "chunks": [],
                "sources": [],
                "total": 0,
            }

    try:
        result = await knowledge_orchestrator.retrieve_knowledge(
            user_id=token_info.user_id,
            task_id=token_info.task_id,
            execution_subtask_id=token_info.subtask_id,
            knowledge_base_id=knowledge_base_id,
            query=query,
            search_hints=search_hints,
            max_results=max_results,
            document_ids=document_ids,
            folder_ids=folder_ids,
            include_subfolders=include_subfolders,
            route_mode="rag_retrieval",
            entrypoint="mcp",
            client_surface="mcp",
        )

        # Convert retrieve_knowledge format to MCP expected format
        # retrieve_knowledge returns: records, total, mode, query, knowledge_base_id, total_estimated_tokens
        # MCP expects: chunks, sources, total, mode, query
        chunks = result.get("records", [])

        # Build sources from chunks
        sources = []
        seen_docs = set()
        for chunk in chunks:
            doc_key = (chunk.get("knowledge_base_id"), chunk.get("document_id"))
            if doc_key not in seen_docs:
                seen_docs.add(doc_key)
                sources.append(
                    {
                        "document_id": chunk.get("document_id"),
                        "document_name": chunk["title"],
                        "knowledge_base_id": chunk.get("knowledge_base_id"),
                        "knowledge_base_name": chunk.get(
                            "knowledge_base_name", "Unknown"
                        ),
                    }
                )

        return {
            "query": result.get("query", query),
            "chunks": chunks,
            "sources": sources,
            "total": result.get("total", 0),
            "mode": result.get("mode", "rag_retrieval"),
        }

    except ValueError as e:
        logger.warning(f"[MCP] search_knowledge_base validation error: {e}")
        return {
            "error": str(e),
            "query": query,
            "chunks": [],
            "sources": [],
            "total": 0,
        }

    except Exception as e:
        logger.error(f"[MCP] search_knowledge_base error: {e}", exc_info=True)
        return {
            "error": str(e),
            "query": query,
            "chunks": [],
            "sources": [],
            "total": 0,
        }


@mcp_tool(
    name="wegent_kb_list_knowledge_bases",
    description="List all knowledge bases accessible to the current user.",
    server="knowledge",
    param_descriptions={
        "scope": "Resource scope - 'all', 'personal', or 'group'",
        "group_name": "Group name (required when scope='group')",
        "limit": "Maximum number of knowledge bases to return",
        "offset": "Start offset for paginated listing",
    },
)
def list_knowledge_bases(
    token_info: TaskTokenInfo,
    scope: str = "all",
    group_name: Optional[str] = None,
    limit: int = DEFAULT_KNOWLEDGE_LIST_LIMIT,
    offset: int = 0,
) -> Dict[str, Any]:
    """
    List all knowledge bases accessible to the current user.

    Args:
        token_info: Task token information containing user context
        scope: Resource scope - "all", "personal", or "group"
        group_name: Group name (required when scope="group")

    Returns:
        Dict with total count and list of knowledge bases
    """
    db = SessionLocal()
    try:
        user = (
            db.get(User, token_info.user_id)
            if token_info.project_group_execution
            else _get_user_from_token(db, token_info)
        )
        if not user:
            return {"error": "User not found", "total": 0, "items": []}
        if limit < 1 or limit > MAX_KNOWLEDGE_LIST_LIMIT:
            return {
                "error": f"limit must be between 1 and {MAX_KNOWLEDGE_LIST_LIMIT}",
                "total": 0,
                "items": [],
            }
        if offset < 0:
            return {
                "error": "offset must be greater than or equal to 0",
                "total": 0,
                "items": [],
            }

        result = knowledge_orchestrator.list_knowledge_bases(
            db=db,
            user=user,
            scope=scope,
            group_name=group_name,
            limit=limit,
            offset=offset,
            **(
                {"allowed_ids": token_info.project_knowledge_base_ids}
                if token_info.project_group_execution
                else {}
            ),
        )

        return {
            "total": result.total,
            "returned_count": result.returned_count,
            "limit": result.limit,
            "offset": result.offset,
            "has_more": result.has_more,
            "items": [item.model_dump() for item in result.items],
        }

    except Exception as e:
        logger.error(f"[MCP] list_knowledge_bases error: {e}", exc_info=True)
        return {"error": str(e), "total": 0, "items": []}

    finally:
        db.close()


@mcp_tool(
    name="wegent_kb_list_documents",
    description="List all documents in a knowledge base, optionally filtered by folder.",
    server="knowledge",
    param_descriptions={
        "knowledge_base_id": "Knowledge base ID to list documents from",
        "folder_id": "Optional folder ID to filter documents by (0 or omit for root/all documents)",
        "include_subfolders": (
            "Whether folder_id includes descendant folders (default: true)"
        ),
        "keyword": "Optional keyword to search document names",
        "sort_by": "Sort field: name, size, createdAt, or updatedAt",
        "sort_order": "Sort order: asc or desc",
        "limit": "Maximum number of documents to return",
        "offset": "Start offset for paginated listing",
    },
)
def list_documents(
    token_info: TaskTokenInfo,
    knowledge_base_id: int,
    folder_id: Optional[int] = None,
    include_subfolders: bool = True,
    keyword: Optional[str] = None,
    sort_by: str = "createdAt",
    sort_order: str = "desc",
    limit: int = DEFAULT_KNOWLEDGE_LIST_LIMIT,
    offset: int = 0,
) -> Dict[str, Any]:
    """
    List all documents in a knowledge base.

    Args:
        token_info: Task token information containing user context
        knowledge_base_id: Knowledge base ID
        folder_id: Optional folder ID to filter documents by
        include_subfolders: Whether folder_id includes descendant folders
        keyword: Optional keyword to search document names
        sort_by: Sort field
        sort_order: Sort order

    Returns:
        Dict with total count and list of documents
    """
    db = SessionLocal()
    try:
        user = _get_read_user_for_knowledge_base(db, token_info, knowledge_base_id)
        if not user:
            return {"error": "User not found", "total": 0, "items": []}
        if limit < 1 or limit > MAX_KNOWLEDGE_LIST_LIMIT:
            return {
                "error": f"limit must be between 1 and {MAX_KNOWLEDGE_LIST_LIMIT}",
                "total": 0,
                "items": [],
            }
        if offset < 0:
            return {
                "error": "offset must be greater than or equal to 0",
                "total": 0,
                "items": [],
            }

        result = knowledge_orchestrator.list_documents(
            db=db,
            user=user,
            knowledge_base_id=knowledge_base_id,
            folder_id=folder_id,
            limit=limit,
            offset=offset,
            include_subfolders=include_subfolders,
            keyword=keyword,
            sort_by=sort_by,
            sort_order=sort_order,
        )

        return {
            "total": result.total,
            "returned_count": result.returned_count,
            "limit": result.limit,
            "offset": result.offset,
            "has_more": result.has_more,
            "items": [item.model_dump() for item in result.items],
        }

    except ValueError as e:
        logger.warning(f"[MCP] list_documents validation error: {e}")
        return {"error": str(e), "total": 0, "items": []}

    except Exception as e:
        logger.error(f"[MCP] list_documents error: {e}", exc_info=True)
        return {"error": str(e), "total": 0, "items": []}

    finally:
        db.close()


@mcp_tool(
    name="wegent_kb_create_knowledge_base",
    description="Create a new knowledge base with auto-configuration for retriever, embedding, and summary model.",
    server="knowledge",
    param_descriptions={
        "name": "Knowledge base name",
        "description": "Optional description for the knowledge base",
        "namespace": "Namespace ('default' for personal, group name for group)",
        "kb_type": "Type of knowledge base ('notebook' or 'classic')",
        "summary_enabled": "Whether to enable summary generation",
    },
)
def create_knowledge_base(
    token_info: TaskTokenInfo,
    name: str,
    description: Optional[str] = None,
    namespace: str = "default",
    kb_type: str = "notebook",
    summary_enabled: bool = True,
) -> Dict[str, Any]:
    """
    Create a new knowledge base with auto-configuration.

    Configuration is automatically selected:
    - retriever: Auto-selects user's first available retriever (priority: user > public)
    - embedding: Auto-selects user's first available embedding model
    - summary_model: Uses the model from current task (via token_info.task_id)

    If no retriever or embedding model is available, the knowledge base will be
    created without RAG configuration.

    Args:
        token_info: Task token information containing user context
        name: Knowledge base name
        description: Optional description
        namespace: Namespace ("default" for personal, group name for group)
        kb_type: Type ("notebook" or "classic")
        summary_enabled: Enable summary generation

    Returns:
        Dict with created knowledge base information
    """
    db = SessionLocal()
    try:
        user = _get_user_from_token(db, token_info)
        if not user:
            return {"error": "User not found"}

        result = knowledge_orchestrator.create_knowledge_base(
            db=db,
            user=user,
            name=name,
            description=description,
            namespace=namespace,
            kb_type=kb_type,
            summary_enabled=summary_enabled,
            task_id=token_info.task_id,  # For resolving summary model
        )

        return result.model_dump()

    except ValueError as e:
        logger.warning(f"[MCP] create_knowledge_base validation error: {e}")
        return {"error": str(e)}

    except Exception as e:
        logger.error(f"[MCP] create_knowledge_base error: {e}", exc_info=True)
        return {"error": str(e)}

    finally:
        db.close()


@mcp_tool(
    name="wegent_kb_create_document",
    description=(
        "Create a document in a knowledge base. Supports text content, base64-encoded "
        "files, URL scraping, or existing attachment reference.\n\n"
        "IMPORTANT for inbox message processing: When the inbox context contains "
        "'contentAttachmentIds', ALWAYS use source_type='attachment' with one of those "
        "IDs instead of source_type='text'. This avoids re-outputting the full content "
        "through the model output window, which is critical for large documents.\n\n"
        "Example for inbox: wegent_kb_create_document(knowledge_base_id=1, name='Article', "
        "source_type='attachment', attachment_id=<contentAttachmentIds[0]>)"
    ),
    server="knowledge",
    param_descriptions={
        "knowledge_base_id": "Target knowledge base ID",
        "name": "Document name",
        "source_type": (
            "Source type: 'text', 'file', 'web', or 'attachment'. "
            "Use 'attachment' for inbox messages (see contentAttachmentIds in inbox context)."
        ),
        "folder_id": "Optional folder ID to place the document in (0 or omit for root folder)",
        "content": "Text content (for source_type='text'). Avoid for large content - use 'attachment' instead.",
        "file_base64": "Base64-encoded file content (for source_type='file')",
        "file_extension": "File extension like 'txt', 'md', 'pdf' (for source_type='file')",
        "url": "URL to scrape (for source_type='web')",
        "attachment_id": (
            "Existing attachment context ID (for source_type='attachment'). "
            "For inbox messages: use a value from contentAttachmentIds in the inbox context. "
            "This is the PREFERRED method - content is read directly from storage without "
            "passing through the model output window."
        ),
        "trigger_indexing": "Whether to trigger RAG indexing (default: True)",
        "trigger_summary": "Whether to trigger summary generation (default: True)",
    },
)
def create_document(
    token_info: TaskTokenInfo,
    knowledge_base_id: int,
    name: str,
    source_type: str,
    folder_id: int = 0,
    content: Optional[str] = None,
    file_base64: Optional[str] = None,
    file_extension: Optional[str] = None,
    url: Optional[str] = None,
    attachment_id: Optional[int] = None,
    trigger_indexing: bool = True,
    trigger_summary: bool = True,
) -> Dict[str, Any]:
    """
    Create a document in a knowledge base.

    Supports four input methods:
    - source_type="text": Direct text content via `content` parameter
    - source_type="file": Base64-encoded file via `file_base64` and `file_extension`
    - source_type="web": URL content scraping via `url` parameter
    - source_type="attachment": Copy existing attachment via `attachment_id` (recommended for large files)

    RAG indexing and summary generation are scheduled via Celery tasks
    and return immediately after document creation.

    Args:
        token_info: Task token information containing user context
        knowledge_base_id: Target knowledge base ID
        name: Document name
        source_type: Source type ("text", "file", "web", or "attachment")
        folder_id: Optional folder ID to place the document in (0 means root folder)
        content: Text content (for source_type="text")
        file_base64: Base64-encoded file content (for source_type="file")
        file_extension: File extension (for source_type="file", e.g., "txt", "md", "pdf")
        url: URL to scrape (for source_type="web")
        attachment_id: Existing attachment ID (for source_type="attachment")
        trigger_indexing: Whether to trigger RAG indexing (default: True)
        trigger_summary: Whether to trigger summary generation (default: True)

    Returns:
        Dict with created document information
    """
    db = SessionLocal()
    try:
        user = _get_user_from_token(db, token_info)
        if not user:
            return {"error": "User not found"}

        # Orchestrator now handles Celery scheduling internally
        result = knowledge_orchestrator.create_document_with_content(
            db=db,
            user=user,
            knowledge_base_id=knowledge_base_id,
            name=name,
            source_type=source_type,
            folder_id=folder_id,
            content=content,
            file_base64=file_base64,
            file_extension=file_extension,
            url=url,
            attachment_id=attachment_id,
            trigger_indexing=trigger_indexing,
            trigger_summary=trigger_summary,
            trigger="mcp",
        )

        return result.model_dump()

    except ValueError as e:
        logger.warning(f"[MCP] create_document validation error: {e}")
        return {"error": str(e)}

    except Exception as e:
        logger.error(f"[MCP] create_document error: {e}", exc_info=True)
        return {"error": str(e)}

    finally:
        db.close()


@mcp_tool(
    name="wegent_kb_import_dingtalk_document",
    description=(
        "Import or refresh a DingTalk node in a knowledge base without directory sync. "
        "Returns the current asynchronous indexing state. "
        "Existing copies retain their folder and original importer's credentials. "
        "Does not change the knowledge base's automatic sync setting."
    ),
    server="knowledge",
    param_descriptions={
        "knowledge_base_id": "Target knowledge base ID",
        "node_id": "DingTalk node ID, not the document URL",
        "folder_id": "Folder for a new document (0 for root); existing copies stay put",
    },
)
@trace_sync(tracer_name="knowledge.mcp")
def import_dingtalk_document(
    token_info: TaskTokenInfo,
    knowledge_base_id: int,
    node_id: str,
    folder_id: int = 0,
) -> Dict[str, Any]:
    """Import a live node through the shared external document lifecycle."""
    try:
        with SessionLocal() as db:
            user = _get_user_from_token(db, token_info)
            if user is None:
                return {"error": "User not found"}
            result = asyncio.run(
                dingtalk_document_import_service.import_node(
                    db, user, knowledge_base_id, node_id, folder_id
                )
            )
            document = (result.created or result.updated or result.processing)[0]
            kb, _ = KnowledgeService.get_knowledge_base(db, knowledge_base_id, user.id)
            return {
                "id": document.id,
                "name": document.name,
                "index_status": document.index_status.value,
                "dingtalk_auto_sync_enabled": bool(kb and is_copy_sync_enabled(kb)),
                "action": (
                    "created"
                    if result.created
                    else "refreshed" if result.updated else "processing"
                ),
            }
    except (ExternalDocumentImportError, ExternalDocumentFetchError, ValueError) as exc:
        return {"error": str(exc)}
    except Exception as exc:
        logger.error("[MCP] DingTalk import failed type=%s", type(exc).__name__)
        return {"error": "DingTalk import failed; please retry later"}


@mcp_tool(
    name="wegent_kb_read_document_content",
    description="Read document content with offset/limit pagination.",
    server="knowledge",
    param_descriptions={
        "document_id": "Document ID to read",
        "offset": "Character offset to start reading from",
        "limit": "Maximum number of characters to return",
    },
)
def read_document_content(
    token_info: TaskTokenInfo,
    document_id: int,
    offset: int = 0,
    limit: int = MAX_DOCUMENT_READ_LIMIT,
) -> Dict[str, Any]:
    """
    Read raw document content with offset/limit pagination.

    Args:
        token_info: Task token information containing user context
        document_id: Document ID
        offset: Character offset to start reading from
        limit: Maximum number of characters to return (defaults to backend limit)

    Returns:
        Dict with document content slice and pagination metadata
    """
    from app.services.knowledge.read_reporting import (
        report_read,
        suppressed_read_events,
    )

    db = SessionLocal()
    invocation_id = uuid4().hex
    reader_id = None
    event_result = {"id": document_id, "error_code": "DOCUMENT_READ_FAILED"}
    suppression = suppressed_read_events.set(True)
    try:
        from app.models.knowledge import KnowledgeDocument

        knowledge_base_id = (
            db.query(KnowledgeDocument.kind_id)
            .filter(KnowledgeDocument.id == document_id)
            .scalar()
        )
        user = (
            _get_read_user_for_knowledge_base(db, token_info, knowledge_base_id)
            if knowledge_base_id is not None
            else _get_user_from_token(db, token_info)
        )
        if not user:
            event_result["error_code"] = "DOCUMENT_READ_IDENTITY_UNRESOLVED"
            return {"error": "User not found"}

        reader_id = getattr(user, "id", None)

        result = knowledge_orchestrator.read_document_content(
            db=db,
            user=user,
            document_id=document_id,
            offset=offset,
            limit=limit,
            entrypoint="mcp",
        )

        payload = result.model_dump()
        event_result = {
            "id": document_id,
            "kb_id": payload.get("kb_id"),
            "offset": payload.get("offset"),
            "returned_length": payload.get("returned_length"),
            "total_length": payload.get("total_length"),
            "has_more": payload.get("has_more"),
        }
        return payload

    except ValueError as e:
        logger.warning(f"[MCP] read_document_content validation error: {e}")
        return {"error": str(e)}

    except Exception as e:
        logger.error(f"[MCP] read_document_content error: {e}", exc_info=True)
        return {"error": str(e)}

    finally:
        suppressed_read_events.reset(suppression)
        try:
            report_read(
                event_result,
                user_id=reader_id,
                actor_user_id=token_info.user_id,
                task_id=token_info.task_id,
                subtask_id=token_info.subtask_id,
                invocation_id=invocation_id,
                entrypoint="mcp",
            )
        except Exception:
            logger.debug("Failed to report MCP document read", exc_info=True)
        db.close()


@mcp_tool(
    name="wegent_kb_update_document_content",
    description="Update document content for text documents and editable plain-text files such as code files, configs, and markup documents.",
    server="knowledge",
    param_descriptions={
        "document_id": "Document ID to update",
        "content": "New content for the document",
        "trigger_reindex": "Whether to trigger RAG re-indexing (default: True)",
    },
)
def update_document_content(
    token_info: TaskTokenInfo,
    document_id: int,
    content: str,
    trigger_reindex: bool = True,
) -> Dict[str, Any]:
    """
    Update document content.

    Supports text documents and editable plain-text file documents including
    code files (py, js, ts, java, go, etc.), configs (yaml, json, env), and
    markup documents (md, html, xml, etc.). Binary files are not editable.
    Re-indexing is scheduled via Celery if trigger_reindex=True.

    Args:
        token_info: Task token information containing user context
        document_id: Document ID
        content: New content
        trigger_reindex: Whether to trigger RAG re-indexing (default: True)

    Returns:
        Dict with update status
    """
    db = SessionLocal()
    try:
        user = _get_user_from_token(db, token_info)
        if not user:
            return {"error": "User not found"}

        # Orchestrator now handles Celery scheduling internally
        result = knowledge_orchestrator.update_document_content(
            db=db,
            user=user,
            document_id=document_id,
            content=content,
            trigger_reindex=trigger_reindex,
        )

        return result

    except ValueError as e:
        logger.warning(f"[MCP] update_document_content validation error: {e}")
        return {"error": str(e)}

    except Exception as e:
        logger.error(f"[MCP] update_document_content error: {e}", exc_info=True)
        return {"error": str(e)}

    finally:
        db.close()


# Build tool registry from decorated functions
# This maintains backward compatibility with the manual dict approach
KNOWLEDGE_MCP_TOOLS = build_mcp_tools_dict(server="knowledge")
