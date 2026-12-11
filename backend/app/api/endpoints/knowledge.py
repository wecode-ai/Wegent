# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
API endpoints for knowledge base and document management.

REST API endpoints delegate business logic to KnowledgeOrchestrator,
which provides a unified interface for both REST API and MCP tools.
"""

import json
import logging
from datetime import datetime
from typing import Annotated, Dict, List, Literal, Optional

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Query,
    Response,
    status,
)
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.api.endpoints._knowledge_multimodal import (
    multimodal_create_kwargs,
    multimodal_update_kwargs,
)
from app.api.endpoints.knowledge_code_wiki import router as code_wiki_router
from app.api.knowledge_deletion_responses import (
    check_batch_deletion_response,
    cleanup_failure_response,
    confirmation_required_response,
    deletion_response,
)
from app.api.knowledge_document_side_effects import (
    schedule_kb_summary_updates_after_deletion,
)
from app.core import security
from app.core.config import settings
from app.core.exceptions import CustomHTTPException
from app.db.session import SessionLocal
from app.models.knowledge import DocumentIndexStatus, KnowledgeDocument
from app.models.user import User
from app.schemas.knowledge import (
    AccessibleKnowledgeResponse,
    AllGroupedKnowledgeResponse,
    BatchDeletionResult,
    BatchDocumentIds,
    BatchOperationResult,
    ContentOrigin,
    DingtalkSyncQueuedResponse,
    DocumentContentUpdate,
    DocumentDetailResponse,
    DocumentMoveRequest,
    DocumentProtectionResponse,
    ExternalDocumentBatchImportRequest,
    ExternalDocumentBatchImportResponse,
    ExternalDocumentImportRequest,
    ExternalDocumentStatusRequest,
    InitialMemberCreate,
    KnowledgeBaseCreate,
    KnowledgeBaseListResponse,
    KnowledgeBaseResponse,
    KnowledgeBaseRetrievalProfileResponse,
    KnowledgeBaseTypeUpdate,
    KnowledgeBaseUpdate,
    KnowledgeCatalogResponse,
    KnowledgeDocumentCreate,
    KnowledgeDocumentListResponse,
    KnowledgeDocumentResponse,
    KnowledgeDocumentSortField,
    KnowledgeDocumentUpdate,
    KnowledgeFolderCreate,
    KnowledgeFolderResponse,
    KnowledgeFolderUpdate,
    KnowledgeNavigationSummaryResponse,
    PersonalKnowledgeBaseGroup,
    ResourceScope,
    SortOrder,
)
from app.schemas.knowledge_multimodal import DocumentReindexRequest
from app.schemas.knowledge_qa_history import QAHistoryResponse
from app.schemas.summary import KnowledgeBaseSummaryUpdateRequest
from app.services.knowledge import (
    KnowledgeFolderService,
    KnowledgeService,
    knowledge_base_qa_service,
)
from app.services.knowledge.catalog import (
    KnowledgeCatalogFilters,
    KnowledgeCatalogSort,
    KnowledgeCategory,
    get_catalog_navigation,
    get_knowledge_catalog_response,
)
from app.services.knowledge.deletion_cleanup import (
    IndexCleanupConfirmationRequired,
)
from app.services.knowledge.dingtalk_auto_sync import (
    is_copy_sync_enabled,
    queue_dingtalk_scan,
)
from app.services.knowledge.document_download_policy import is_original_download_allowed
from app.services.knowledge.external_document_import import (
    ExternalDocumentImportError,
    external_document_import_service,
)
from app.services.knowledge.namespace_utils import NamespaceLevel
from app.services.knowledge.orchestrator import (
    DEFAULT_KNOWLEDGE_LIST_LIMIT,
    MAX_DOCUMENT_READ_LIMIT,
    MAX_KNOWLEDGE_LIST_LIMIT,
    DocumentPreviewNotReadyError,
    knowledge_orchestrator,
)
from app.services.knowledge.retrieval_profile import get_profile
from app.services.rag.remote_gateway import RemoteRagGatewayError
from shared.knowledge_cleanup import ContentDeletionOutcome
from shared.telemetry.decorators import (
    add_span_event,
    trace_async,
    trace_sync,
)

logger = logging.getLogger(__name__)

router = APIRouter()

# Registered before any route defined here, which is load-bearing rather than tidy:
# code wiki paths sit under the same prefix, and `/{knowledge_base_id}` below would
# match `/code-wikis` first and try to read "code-wikis" as an id.
router.include_router(code_wiki_router)


def _serialize_standalone_document_detail(
    detail: DocumentDetailResponse | dict,
    *,
    include_content: bool,
    include_summary: bool,
) -> dict:
    """Preserve the standalone endpoint's pre-refactor response shape."""
    payload = detail.model_dump() if hasattr(detail, "model_dump") else dict(detail)
    response = {
        "document_id": payload["document_id"],
    }
    if include_content:
        response["content"] = payload.get("content")
        response["content_length"] = payload.get("content_length")
        response["truncated"] = payload.get("truncated")
    if include_summary:
        response["summary"] = payload.get("summary")
    return response


def _dump_retrieval_config_for_api(retrieval_config) -> dict | None:
    if retrieval_config is None:
        return None
    return retrieval_config.model_dump(exclude_unset=True)


def _raise_document_detail_http_error(error: ValueError) -> None:
    """Map orchestrator/service errors to stable HTTP responses.

    Mapping rules:
    - "not found"  -> 404
    - "access denied" or "permission" -> 403
    - anything else -> 400
    """
    if isinstance(error, CustomHTTPException):
        raise error
    if isinstance(error, DocumentPreviewNotReadyError):
        raise CustomHTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(error),
            error_code="document_preview_not_ready",
        ) from error

    error_msg = str(error)
    lower = error_msg.lower()
    if "not found" in lower:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=error_msg,
        )
    if "access denied" in lower or "permission" in lower:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=error_msg,
        )
    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail=error_msg,
    )


def _validate_knowledge_base_access_or_raise(
    db: Session,
    *,
    knowledge_base_id: int,
    user: User,
):
    """Restore the KB-scoped endpoint's KB-level error semantics."""
    knowledge_base, has_access = KnowledgeService.get_knowledge_base(
        db=db,
        knowledge_base_id=knowledge_base_id,
        user_id=user.id,
    )
    if not knowledge_base:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )
    return knowledge_base


# ============== Knowledge Base Endpoints ==============


@router.post(
    "/{knowledge_base_id}/dingtalk-sync",
    response_model=DingtalkSyncQueuedResponse,
    status_code=status.HTTP_202_ACCEPTED,
)
@trace_sync("trigger_dingtalk_copy_sync", "knowledge.api")
def trigger_dingtalk_copy_sync(
    knowledge_base_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> DingtalkSyncQueuedResponse:
    """Queue the same daily scan for one managed KB without waiting for Beat."""
    kb = _validate_knowledge_base_access_or_raise(
        db, knowledge_base_id=knowledge_base_id, user=current_user
    )
    if not KnowledgeService.can_manage_knowledge_base(db, kb.id, current_user.id):
        raise HTTPException(
            status_code=403, detail="Knowledge base management required"
        )
    if not is_copy_sync_enabled(kb):
        raise HTTPException(status_code=400, detail="Enable DingTalk auto sync first")
    try:
        task_id = queue_dingtalk_scan(kb.id)
    except Exception as exc:
        logger.exception("Failed to queue DingTalk sync for knowledge base %s", kb.id)
        raise HTTPException(
            status_code=503, detail="Could not queue DingTalk sync"
        ) from exc
    logger.info(
        "[DingTalk Sync] scan queued kb_id=%s task_id=%s user_id=%s",
        kb.id,
        task_id,
        current_user.id,
    )
    return DingtalkSyncQueuedResponse(task_id=task_id, status="queued")


@router.get("", response_model=KnowledgeCatalogResponse | KnowledgeBaseListResponse)
@trace_sync("list_knowledge_bases", "knowledge.api")
def list_knowledge_bases(
    scope: str = Query(
        default="all",
        description="Resource scope: personal, group, organization, or all",
    ),
    group_name: Optional[str] = Query(
        default=None,
        description="Group name (required when scope is group)",
    ),
    limit: int = Query(
        default=DEFAULT_KNOWLEDGE_LIST_LIMIT,
        ge=1,
        le=MAX_KNOWLEDGE_LIST_LIMIT,
        description="Maximum number of knowledge bases to return",
    ),
    offset: int = Query(
        default=0,
        ge=0,
        description="Start offset for paginated knowledge base listing",
    ),
    catalog: bool = False,
    query: str | None = None,
    exact_name: str | None = None,
    match_description: bool = False,
    category: KnowledgeCategory = "all",
    include_code: bool = True,
    include_code_availability: bool = False,
    include_counts: bool = True,
    ids_only: bool = False,
    include_management: bool = False,
    space_level: NamespaceLevel | None = None,
    space_namespace: str | None = None,
    ownership: Literal["mine", "shared"] | None = None,
    level: str | None = None,
    binding_group: str | None = None,
    candidate_ids: Annotated[list[int] | None, Query(max_length=50)] = None,
    sort_by: KnowledgeCatalogSort = "created",
    ascending: bool = False,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    List knowledge bases based on scope.

    - **scope=personal**: Only user's own personal knowledge bases
    - **scope=group**: Knowledge bases from a specific group (requires group_name)
    - **scope=organization**: Organization knowledge bases (visible to all, admin only for management)
    - **scope=all**: All accessible knowledge bases (personal + team)
    """
    try:
        resource_scope = ResourceScope(scope)
    except ValueError:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid scope: {scope}. Must be one of: personal, group, organization, all",
        )

    if resource_scope == ResourceScope.GROUP and not group_name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="group_name is required when scope is group",
        )

    if catalog:
        if ids_only and (not candidate_ids or offset != 0):
            raise HTTPException(
                status_code=400,
                detail="ids_only requires candidate IDs and offset zero",
            )
        return get_knowledge_catalog_response(
            db,
            current_user.id,
            KnowledgeCatalogFilters(
                scope=resource_scope,
                group_name=group_name,
                keyword=query,
                exact_name=exact_name,
                match_description=match_description,
                category=category,
                include_code=include_code,
                include_code_availability=include_code_availability,
                space_level=space_level,
                space_namespace=space_namespace,
                ownership=ownership,
                level=level,
                binding_group=binding_group,
                candidate_ids=tuple(candidate_ids or ()),
                sort_by=sort_by,
                ascending=ascending,
                offset=offset,
                limit=limit,
            ),
            include_counts=include_counts,
            ids_only=ids_only,
            include_management=include_management,
        )

    # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
    return knowledge_orchestrator.list_knowledge_bases(
        db=db,
        user=current_user,
        scope=scope,
        group_name=group_name,
        limit=limit,
        offset=offset,
    )


@router.get("/accessible", response_model=AccessibleKnowledgeResponse)
@trace_sync("get_accessible_knowledge", "knowledge.api")
def get_accessible_knowledge(
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get all knowledge bases accessible to the current user.

    Returns both personal and team knowledge bases organized by group.
    This endpoint is designed for AI chat integration.
    """
    return KnowledgeService.get_accessible_knowledge(
        db=db,
        user_id=current_user.id,
    )


@router.get("/personal/grouped", response_model=PersonalKnowledgeBaseGroup)
@trace_sync("get_personal_knowledge_bases_grouped", "knowledge.api")
def get_personal_knowledge_bases_grouped(
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get personal knowledge bases grouped by ownership.

    Returns knowledge bases in two groups:
    - **created_by_me**: Knowledge bases created by the current user
    - **shared_with_me**: Knowledge bases shared with the current user by others
    """
    return KnowledgeService.get_personal_knowledge_bases_grouped(
        db=db,
        user_id=current_user.id,
    )


@router.get(
    "/all-grouped",
    response_model=KnowledgeNavigationSummaryResponse | AllGroupedKnowledgeResponse,
)
@trace_sync("get_all_knowledge_bases_grouped", "knowledge.api")
def get_all_knowledge_bases_grouped(
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
    metadata_only: bool = False,
    include_counts: bool = True,
    include_code: bool = True,
):
    """
    Get all knowledge bases accessible to the user, grouped by scope.

    This endpoint returns all knowledge bases in a single request, solving the N+1 query problem.
    The response is organized into:
    - **personal**: Knowledge bases created by the user and shared with the user
    - **groups**: Knowledge bases from team groups the user has access to
    - **organization**: Organization-level knowledge bases (visible to all)
    - **summary**: Counts for each category

    With metadata_only, return a navigation summary without knowledge-base rows.
    """
    if metadata_only:
        return get_catalog_navigation(
            db,
            current_user.id,
            include_counts=include_counts,
            include_code=include_code,
        )
    return KnowledgeService.get_all_knowledge_bases_grouped(
        db=db,
        user_id=current_user.id,
    )


@router.get("/config")
@trace_sync("get_knowledge_config", "knowledge.api")
def get_knowledge_config():
    """
    Get knowledge base configuration.

    Returns system-level configuration for knowledge base features.
    This is used by frontend to determine which features are enabled.
    """
    return {
        "chunk_storage_enabled": settings.CHUNK_STORAGE_ENABLED,
    }


@router.get(
    "/code-wiki-retrieval-profile",
    response_model=KnowledgeBaseRetrievalProfileResponse,
)
def get_knowledge_base_retrieval_profile(
    db: Session = Depends(get_db),
    current_user: User = Depends(security.get_current_user),
) -> KnowledgeBaseRetrievalProfileResponse:
    """Return safe public resource references for new knowledge base forms."""
    del current_user
    retrieval_config, version, health = get_profile(db)
    return {
        "version": version,
        "retrieval_config": retrieval_config,
        "health": health,
    }


@router.get("/organization-namespace")
@trace_sync("get_organization_namespace", "knowledge.api")
def get_organization_namespace(
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get the organization-level namespace name.

    Returns the namespace name that has level='organization'.
    This is used by frontend when creating organization knowledge bases.

    Returns:
        {"namespace": str} - The organization namespace name, or null if not configured
    """
    from app.models.namespace import Namespace
    from app.schemas.namespace import GroupLevel

    org_namespace = (
        db.query(Namespace)
        .filter(
            Namespace.level == GroupLevel.organization.value,
            Namespace.is_active == True,
        )
        .first()
    )

    return {
        "namespace": org_namespace.name if org_namespace else None,
    }


@router.get("/multimodal-default-prompts")
@trace_sync("get_multimodal_default_prompts", "knowledge.api")
def get_multimodal_default_prompts(
    current_user: User = Depends(security.get_current_user),
):
    """Return the system default multimodal analysis prompts.

    Used by the frontend to prefill the prompt editors in the KB create/edit,
    upload advanced settings, and "modify prompt & re-analyze" dialogs. The
    values are the single source of truth from ``shared.models.multimodal_prompts``
    (the same constants the converter falls back to at runtime).

    ``enabled`` mirrors the global ``KNOWLEDGE_MULTIMODAL_ENABLED`` switch so the
    frontend can hide the entire multimodal UI when the pipeline is disabled.
    """
    from shared.models.multimodal_prompts import (
        DEFAULT_IMAGE_PROMPT,
        DEFAULT_VIDEO_PROMPT,
    )

    return {
        "enabled": settings.KNOWLEDGE_MULTIMODAL_ENABLED,
        "video_prompt": DEFAULT_VIDEO_PROMPT,
        "image_prompt": DEFAULT_IMAGE_PROMPT,
    }


def _add_initial_kb_members(
    db: Session,
    kb_id: int,
    current_user: User,
    members: list[InitialMemberCreate],
) -> None:
    """Add initial members to a knowledge base after creation."""
    from app.services.share import knowledge_share_service

    members_data: list[tuple[int, BaseRole, str | None, str | None, str | None]] = []
    for member in members:
        target_user_id = 0
        entity_type = member.entity_type if member.entity_type else "user"
        entity_id = member.entity_id
        if entity_type == "user":
            try:
                target_user_id = int(entity_id)
            except (ValueError, TypeError):
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid user ID: {entity_id}",
                )
            entity_id = None
        members_data.append(
            (
                target_user_id,
                member.role,
                entity_type,
                entity_id,
                member.entity_display_name,
            )
        )

    result = knowledge_share_service.batch_add_members(
        db=db,
        resource_id=kb_id,
        current_user_id=current_user.id,
        members_data=members_data,
    )

    if result.failed:
        details = ", ".join(
            f"{f.entity_id or f.user_id}: {f.error}" for f in result.failed
        )
        raise HTTPException(
            status_code=400,
            detail=f"Failed to add some members: {details}",
        )


@router.post(
    "",
    response_model=KnowledgeBaseResponse,
    status_code=status.HTTP_201_CREATED,
)
@trace_sync("create_knowledge_base", "knowledge.api")
def create_knowledge_base(
    data: KnowledgeBaseCreate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Create a new knowledge base.

    - **namespace=default**: Personal knowledge base
    - **namespace=<group_name>**: Team knowledge base (requires Maintainer+ permission)
    - **members**: Optional initial members to add after creation
    """
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
        result = knowledge_orchestrator.create_knowledge_base(
            db=db,
            user=current_user,
            name=data.name,
            description=data.description,
            namespace=data.namespace or "default",
            direct_access_requirement=data.direct_access_requirement,
            allow_document_download=data.allow_document_download,
            kb_type=data.kb_type or "notebook",
            dingtalk_auto_sync_enabled=data.dingtalk_auto_sync_enabled,
            summary_enabled=data.summary_enabled,
            rag_config_mode=data.rag_config_mode,
            retrieval_config=_dump_retrieval_config_for_api(data.retrieval_config),
            summary_model_ref=data.summary_model_ref,
            guided_questions=data.guided_questions,
            max_calls_per_conversation=data.max_calls_per_conversation,
            exempt_calls_before_check=data.exempt_calls_before_check,
            **multimodal_create_kwargs(data),
        )

        # Add initial members if provided
        if data.members:
            _add_initial_kb_members(db, result.id, current_user, data.members)

        add_span_event(
            "knowledge.base.created",
            {
                "kb_id": str(result.id),
                "name": data.name,
                "namespace": data.namespace or "default",
                "user_id": str(current_user.id),
            },
        )
        return result
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Knowledge base with name '{data.name}' already exists in this namespace",
        )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


@router.get(
    "/{knowledge_base_id}/document-protection",
    response_model=DocumentProtectionResponse,
)
def get_document_protection(
    knowledge_base_id: int,
    response: Response,
    preview_watermark: bool = Query(
        False,
        description="Include the viewer identity required by external-link previews",
    ),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> DocumentProtectionResponse:
    """Return UI-only protection state; file exits still authorize independently."""
    knowledge_base, has_access = KnowledgeService.get_knowledge_base(
        db=db,
        knowledge_base_id=knowledge_base_id,
        user_id=current_user.id,
    )
    if not knowledge_base or not has_access:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )

    download_allowed = is_original_download_allowed(db, knowledge_base)
    response.headers["Cache-Control"] = "private, no-store"
    return DocumentProtectionResponse(
        original_download_allowed=download_allowed,
        watermark_text=(
            _document_watermark_text(current_user)
            if preview_watermark or not download_allowed
            else None
        ),
    )


def _document_watermark_text(user: User) -> str:
    """Build the reader identity watermark from the stored employee profile."""
    # A blank user_name would render an empty watermark tile, so fall back to
    # the stable user id as the visible identity.
    user_name = user.user_name.strip() or str(user.id)
    try:
        preferences = json.loads(user.preferences or "{}")
    except (TypeError, json.JSONDecodeError):
        preferences = {}
    if not isinstance(preferences, dict):
        preferences = {}
    employee_id = preferences.get("employee_id")
    if isinstance(employee_id, (int, float)) and not isinstance(employee_id, bool):
        employee_id = str(employee_id)
    if not isinstance(employee_id, str) or not employee_id.strip():
        return user_name
    employee_id = employee_id.strip()
    if employee_id == user_name:
        return user_name
    return f"{user_name} {employee_id}"


@router.get("/{knowledge_base_id}", response_model=KnowledgeBaseResponse)
@trace_sync("get_knowledge_base", "knowledge.api")
def get_knowledge_base(
    knowledge_base_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """Get a knowledge base by ID."""
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
        return knowledge_orchestrator.get_knowledge_base(
            db=db,
            user=current_user,
            knowledge_base_id=knowledge_base_id,
        )
    except ValueError as e:
        error_msg = str(e)
        if "access denied" in error_msg.lower():
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Access denied",
            )
        elif "not found" in error_msg.lower():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Knowledge base not found",
            )
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=error_msg,
            )


@router.put("/{knowledge_base_id}", response_model=KnowledgeBaseResponse)
@trace_sync("update_knowledge_base", "knowledge.api")
def update_knowledge_base(
    knowledge_base_id: int,
    data: KnowledgeBaseUpdate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """Update a knowledge base."""
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
        result = knowledge_orchestrator.update_knowledge_base(
            db=db,
            user=current_user,
            knowledge_base_id=knowledge_base_id,
            name=data.name,
            description=data.description,
            kb_type=data.kb_type,
            direct_access_requirement=data.direct_access_requirement,
            allow_document_download=data.allow_document_download,
            retrieval_config=_dump_retrieval_config_for_api(data.retrieval_config),
            dingtalk_auto_sync_enabled=data.dingtalk_auto_sync_enabled,
            summary_enabled=data.summary_enabled,
            summary_model_ref=data.summary_model_ref,
            execution_model_ref=data.execution_model_ref,
            execution_model_ref_is_set="execution_model_ref" in data.model_fields_set,
            show_generation_task=data.show_generation_task,
            generation_strategy=data.generation_strategy,
            generation_strategy_is_set=("generation_strategy" in data.model_fields_set),
            guided_questions=data.guided_questions,
            max_calls_per_conversation=data.max_calls_per_conversation,
            exempt_calls_before_check=data.exempt_calls_before_check,
            multimodal_update_fields=multimodal_update_kwargs(data),
        )
        add_span_event(
            "knowledge.base.updated",
            {
                "kb_id": str(knowledge_base_id),
                "user_id": str(current_user.id),
            },
        )
        return result
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


@router.delete(
    "/{knowledge_base_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={200: {"model": ContentDeletionOutcome}},
)
@trace_sync("delete_knowledge_base", "knowledge.api")
def delete_knowledge_base(
    knowledge_base_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
    continue_on_external_engine_failure: bool = False,
    include_cleanup_result: bool = False,
) -> Response:
    """Delete an empty knowledge base or a removable Code Wiki."""
    include_cleanup_result = (
        include_cleanup_result or continue_on_external_engine_failure
    )
    try:
        deleted = KnowledgeService.delete_knowledge_base(
            db=db,
            knowledge_base_id=knowledge_base_id,
            user_id=current_user.id,
            **(
                {"continue_on_external_engine_failure": True}
                if continue_on_external_engine_failure
                else {}
            ),
            **({"return_outcome": True} if include_cleanup_result else {}),
        )

        if not deleted:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Knowledge base not found or access denied",
            )

        add_span_event(
            "knowledge.base.deleted",
            {
                "kb_id": str(knowledge_base_id),
                "user_id": str(current_user.id),
            },
        )
        return deletion_response(
            deleted if isinstance(deleted, ContentDeletionOutcome) else None,
            include_cleanup_result,
        )
    except IndexCleanupConfirmationRequired as error:
        raise confirmation_required_response(error) from error
    except RemoteRagGatewayError as error:
        raise cleanup_failure_response(error) from error
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(e),
        )


@router.patch("/{knowledge_base_id}/type", response_model=KnowledgeBaseResponse)
@trace_sync("update_knowledge_base_type", "knowledge.api")
def update_knowledge_base_type(
    knowledge_base_id: int,
    data: KnowledgeBaseTypeUpdate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Update the default opening view for the knowledge base.

    - 'notebook': Open Notebook view by default when the URL does not specify a view
    - 'classic': Open document view by default when the URL does not specify a view
    """
    try:
        knowledge_base = KnowledgeService.update_knowledge_base_type(
            db=db,
            knowledge_base_id=knowledge_base_id,
            user_id=current_user.id,
            new_type=data.kb_type,
        )

        if not knowledge_base:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Knowledge base not found or access denied",
            )

        return KnowledgeBaseResponse.from_kind(
            knowledge_base,
            KnowledgeService.get_document_count(db, knowledge_base.id),
        )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


# ============== Knowledge Document Endpoints ==============


@router.get(
    "/{knowledge_base_id}/documents",
    response_model=KnowledgeDocumentListResponse,
)
@trace_sync("list_documents", "knowledge.api")
def list_documents(
    knowledge_base_id: int,
    folder_id: Optional[int] = Query(
        default=None, ge=0, description="Filter documents by folder (None = all)"
    ),
    include_subfolders: bool = Query(
        default=False,
        description="Whether folder_id includes descendant folders",
    ),
    keyword: Optional[str] = Query(
        default=None,
        description="Search keyword for document names",
    ),
    sort_by: KnowledgeDocumentSortField = Query(
        default=KnowledgeDocumentSortField.CREATED_AT,
        description="Document sort field",
    ),
    sort_order: SortOrder = Query(
        default=SortOrder.DESC,
        description="Document sort order",
    ),
    origin: Optional[ContentOrigin] = Query(
        default=None,
        description="Filter documents by content origin",
    ),
    limit: int = Query(
        default=DEFAULT_KNOWLEDGE_LIST_LIMIT,
        ge=1,
        le=MAX_KNOWLEDGE_LIST_LIMIT,
        description="Maximum number of documents to return",
    ),
    offset: int = Query(
        default=0,
        ge=0,
        description="Start offset for paginated document listing",
    ),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """List documents in a knowledge base. Optionally filter by folder_id."""
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
        return knowledge_orchestrator.list_documents(
            db=db,
            user=current_user,
            knowledge_base_id=knowledge_base_id,
            folder_id=folder_id,
            limit=limit,
            offset=offset,
            include_subfolders=include_subfolders,
            keyword=keyword,
            sort_by=sort_by.value,
            sort_order=sort_order.value,
            content_origin=origin.value if origin is not None else None,
        )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(e),
        )


@router.post(
    "/{knowledge_base_id}/documents",
    response_model=KnowledgeDocumentResponse,
    status_code=status.HTTP_201_CREATED,
)
@trace_async("create_document", "knowledge.api")
async def create_document(
    knowledge_base_id: int,
    data: KnowledgeDocumentCreate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Create a new document in a knowledge base.

    The attachment_id should reference an already uploaded attachment
    via /api/attachments/upload endpoint.

    After creating the document, automatically triggers RAG indexing via Celery
    if the knowledge base has retrieval_config configured.
    """
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
        result = knowledge_orchestrator.create_document_from_attachment(
            db=db,
            user=current_user,
            knowledge_base_id=knowledge_base_id,
            data=data,
            trigger_indexing=True,
            trigger_summary=True,
        )

        add_span_event(
            "knowledge.document.created",
            {
                "document_id": str(result.id),
                "knowledge_base_id": str(knowledge_base_id),
                "user_id": str(current_user.id),
            },
        )

        return result

    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        )


@router.post(
    "/{knowledge_base_id}/documents/external-import",
    response_model=KnowledgeDocumentResponse,
    status_code=status.HTTP_201_CREATED,
)
@trace_async("import_external_document", "knowledge.api")
async def import_external_document(
    knowledge_base_id: int,
    data: ExternalDocumentImportRequest,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeDocument:
    """
    Import one external provider document into this knowledge base.

    A new resource creates a placeholder immediately. An existing settled copy
    refreshes in place while preserving its Wegent name and folder; an active
    copy is returned without dispatching duplicate work. Background tasks reuse
    the regular conversion and indexing pipeline.
    """
    try:
        result = external_document_import_service.import_document(
            db=db,
            user=current_user,
            knowledge_base_id=knowledge_base_id,
            provider_id=data.provider,
            external_resource_id=data.external_resource_id,
            folder_id=data.folder_id,
        )
    except ExternalDocumentImportError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=str(exc),
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    add_span_event(
        "knowledge.document.external_imported",
        {
            "document_id": str(result.id),
            "knowledge_base_id": str(knowledge_base_id),
            "provider": data.provider,
            "user_id": str(current_user.id),
        },
    )

    return result


@router.post(
    "/{knowledge_base_id}/documents/external-import-batch",
    response_model=ExternalDocumentBatchImportResponse,
    status_code=status.HTTP_201_CREATED,
)
@trace_async("import_external_document_batch", "knowledge.api")
async def import_external_document_batch(
    knowledge_base_id: int,
    data: ExternalDocumentBatchImportRequest,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> ExternalDocumentBatchImportResponse:
    """
    Import several external provider documents into this knowledge base.

    Creates one placeholder document per distinct external resource; background
    tasks then fetch each body and reuse the regular conversion and indexing
    pipeline. Existing settled documents refresh in place; active attempts are
    reused without dispatching duplicate work.
    """
    try:
        result = external_document_import_service.import_documents(
            db=db,
            user=current_user,
            knowledge_base_id=knowledge_base_id,
            provider_id=data.provider,
            external_resource_ids=data.external_resource_ids,
            folder_id=data.folder_id,
        )
    except ExternalDocumentImportError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=str(exc),
        ) from exc
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    add_span_event(
        "knowledge.document.external_import_batched",
        {
            "knowledge_base_id": str(knowledge_base_id),
            "provider": data.provider,
            "created_count": str(len(result.created)),
            "updated_count": str(len(result.updated)),
            "processing_count": str(len(result.processing)),
            "user_id": str(current_user.id),
        },
    )

    return ExternalDocumentBatchImportResponse(
        created=[
            KnowledgeDocumentResponse.model_validate(document)
            for document in result.created
        ],
        updated=[
            KnowledgeDocumentResponse.model_validate(document)
            for document in result.updated
        ],
        processing=[
            KnowledgeDocumentResponse.model_validate(document)
            for document in result.processing
        ],
        requested_count=result.requested_count,
    )


@router.post(
    "/{knowledge_base_id}/documents/external-import-status",
    response_model=dict[str, DocumentIndexStatus],
)
@trace_sync("get_external_document_import_statuses", "knowledge.api")
def get_external_document_import_statuses(
    knowledge_base_id: int,
    data: ExternalDocumentStatusRequest,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, DocumentIndexStatus]:
    """Check candidate identities across the entire current knowledge base."""
    try:
        return external_document_import_service.get_import_statuses(
            db,
            current_user,
            knowledge_base_id,
            data.provider,
            data.external_resource_ids,
        )
    except ExternalDocumentImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc


# Document-specific endpoints (without knowledge_base_id in path)
document_router = APIRouter()


@document_router.get("/{document_id}", response_model=KnowledgeDocumentResponse)
@trace_sync("get_document", "knowledge.api")
def get_document(
    document_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeDocumentResponse:
    """Get current document metadata and processing state by ID."""
    try:
        return knowledge_orchestrator.get_document(
            db=db,
            user=current_user,
            document_id=document_id,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=str(exc),
        ) from exc


@document_router.put("/{document_id}", response_model=KnowledgeDocumentResponse)
@trace_sync("update_document", "knowledge.api")
def update_document(
    document_id: int,
    data: KnowledgeDocumentUpdate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """Update a document (enable/disable status)."""
    try:
        document = KnowledgeService.update_document(
            db=db,
            document_id=document_id,
            user_id=current_user.id,
            data=data,
        )

        if not document:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Document not found or access denied",
            )

        return KnowledgeDocumentResponse.model_validate(document)
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(e),
        )


@document_router.post("/{document_id}/reindex")
@trace_async("reindex_document", "knowledge.api")
async def reindex_document(
    document_id: int,
    payload: Optional[DocumentReindexRequest] = None,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    """
    Trigger re-indexing for a document via Celery.

    Re-indexes the document using the knowledge base's configured retriever
    and embedding model. Only works for documents in knowledge bases with
    RAG configured.

    An optional body may carry ``multimodal_analysis_prompt``: when present it
    is written into the document's ``source_config`` (overriding the KB default)
    before re-dispatch, enabling the "modify prompt & re-analyze" flow to reuse
    this endpoint. A blank value clears the document override (revert to the
    KB default). Absent body / field = leave the stored prompt unchanged.

    Returns:
        Success message indicating reindex has started
    """
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic).
        # The optional multimodal prompt override is forwarded to the orchestrator, which persists
        # it into the document's source_config AFTER the access check — so an unauthorized caller
        # cannot poison the stored prompt. None = leave unchanged; "" = clear (revert to KB default).
        result = knowledge_orchestrator.reindex_document(
            db=db,
            user=current_user,
            document_id=document_id,
            trigger_summary=False,  # Don't re-generate summary on reindex
            multimodal_prompt_override=(
                payload.multimodal_analysis_prompt if payload else None
            ),
        )
        add_span_event(
            "knowledge.document.reindex.scheduled",
            {
                "document_id": str(document_id),
                "user_id": str(current_user.id),
            },
        )
        return result
    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=error_msg,
            )
        elif "access denied" in error_msg.lower():
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=error_msg,
            )
        else:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=error_msg,
            )


@document_router.post(
    "/{document_id}/external-import/retry",
    response_model=KnowledgeDocumentResponse,
)
@trace_sync("retry_external_document_import", "knowledge.api")
def retry_external_document_import(
    document_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeDocumentResponse:
    """
    Retry the background import of one external document record.

    Reuses the same document row: the retry claim advances its index
    generation, clears the recorded failure, and re-dispatches the import
    task. This is the dedicated entry for external imports — a failed import
    has no valid attachment, so the ordinary reindex flow does not apply.
    """
    try:
        result = external_document_import_service.retry_document_import(
            db=db,
            user=current_user,
            document_id=document_id,
        )
    except ExternalDocumentImportError as exc:
        raise HTTPException(
            status_code=exc.status_code,
            detail=str(exc),
        ) from exc

    add_span_event(
        "knowledge.document.external_import_retried",
        {
            "document_id": str(document_id),
            "user_id": str(current_user.id),
        },
    )
    return KnowledgeDocumentResponse.model_validate(result)


@document_router.post(
    "/{document_id}/external-sync",
    response_model=KnowledgeDocumentResponse,
)
@trace_sync("synchronize_external_document", "knowledge.api")
def synchronize_external_document(
    document_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeDocumentResponse:
    """Fetch and re-index the latest body of an imported external document."""
    try:
        result = external_document_import_service.request_source_refresh(
            db=db, user=current_user, document_id=document_id
        )
    except ExternalDocumentImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc)) from exc
    add_span_event(
        "knowledge.document.external_sync_requested",
        {"document_id": str(document_id), "user_id": str(current_user.id)},
    )
    return KnowledgeDocumentResponse.model_validate(result)


@document_router.delete(
    "/{document_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    responses={200: {"model": ContentDeletionOutcome}},
)
@trace_sync("delete_document", "knowledge.api")
def delete_document(
    document_id: int,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
    continue_on_external_engine_failure: bool = False,
    include_cleanup_result: bool = False,
) -> Response:
    """Delete a document from the knowledge base."""
    include_cleanup_result = (
        include_cleanup_result or continue_on_external_engine_failure
    )

    try:
        result = KnowledgeService.delete_document(
            db=db,
            document_id=document_id,
            user_id=current_user.id,
            **(
                {"continue_on_external_engine_failure": True}
                if continue_on_external_engine_failure
                else {}
            ),
        )

        if not result.success:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Document not found or access denied",
            )

        add_span_event(
            "knowledge.document.deleted",
            {
                "document_id": str(document_id),
                "kb_id": str(result.kb_id) if result.kb_id else "unknown",
                "user_id": str(current_user.id),
            },
        )

        # Trigger KB summary update in background after successful deletion
        if result.kb_id is not None:
            logger.info(
                f"[KnowledgeAPI] Scheduling KB summary update after deletion: "
                f"kb_id={result.kb_id}, document_id={document_id}"
            )
            schedule_kb_summary_updates_after_deletion(
                background_tasks,
                kb_ids=[result.kb_id],
                user_id=current_user.id,
                user_name=current_user.user_name,
            )

        return deletion_response(
            result.cleanup if include_cleanup_result else None, include_cleanup_result
        )
    except IndexCleanupConfirmationRequired as error:
        raise confirmation_required_response(error) from error
    except RemoteRagGatewayError as e:
        raise cleanup_failure_response(e) from e
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=str(e),
        )


@document_router.put("/{document_id}/content")
@trace_async("update_document_content", "knowledge.api")
async def update_document_content(
    document_id: int,
    data: DocumentContentUpdate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> dict:
    """
    Update document content for text documents and editable plain-text files.

    Overwrites the underlying attachment content and triggers RAG re-indexing
    via Celery. Only Owner or Maintainer of the knowledge base can update
    documents.

    Returns:
        Success message with document_id
    """
    try:
        # Use Orchestrator for unified business logic (REST API and MCP tools share the same logic)
        result = knowledge_orchestrator.update_document_content(
            db=db,
            user=current_user,
            document_id=document_id,
            content=data.content,
            trigger_reindex=True,
        )

        add_span_event(
            "knowledge.document.content_updated",
            {
                "document_id": str(document_id),
                "user_id": str(current_user.id),
            },
        )

        return result

    except ValueError as e:
        error_msg = str(e)
        if "not found" in error_msg.lower() or "access denied" in error_msg.lower():
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=error_msg,
            )
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=error_msg,
        )


# ============== Batch Document Operations ==============


@document_router.get("/{document_id}/detail")
@trace_async("get_document_detail_standalone", "knowledge.api")
async def get_document_detail_standalone(
    document_id: int,
    include_content: bool = Query(True, description="Include document content"),
    include_summary: bool = Query(True, description="Include document summary"),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get document detail (content and/or summary) without requiring knowledge base ID.

    This is a convenience endpoint for getting document content when the kb_id
    is not readily available (e.g., in citation tooltips).
    """
    try:
        detail = await knowledge_orchestrator.get_document_detail(
            db=db,
            user=current_user,
            document_id=document_id,
            include_content=include_content,
            include_summary=include_summary,
            offset=0,
            limit=MAX_DOCUMENT_READ_LIMIT,
        )
        return _serialize_standalone_document_detail(
            detail,
            include_content=include_content,
            include_summary=include_summary,
        )
    except ValueError as error:
        _raise_document_detail_http_error(error)


@document_router.post("/batch/delete", response_model=BatchDeletionResult)
@trace_sync("batch_delete_documents", "knowledge.api")
def batch_delete_documents(
    data: BatchDocumentIds,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
    continue_on_external_engine_failure: bool = False,
    include_cleanup_result: bool = False,
):
    """
    Batch delete multiple documents.

    Deletes all specified documents that the user has permission to delete.
    Returns a summary of successful and failed operations.
    Each item retains its own deletion and cleanup outcome.
    """
    batch_result = KnowledgeService.batch_delete_documents(
        db=db,
        document_ids=data.document_ids,
        user_id=current_user.id,
        **(
            {"continue_on_external_engine_failure": True}
            if continue_on_external_engine_failure
            else {}
        ),
    )

    result = batch_result.result
    kb_ids = batch_result.kb_ids

    add_span_event(
        "knowledge.documents.batch_deleted",
        {
            "success_count": str(result.success_count),
            "failed_count": str(result.failed_count),
            "kb_ids": str(list(kb_ids)) if kb_ids else "[]",
            "user_id": str(current_user.id),
        },
    )

    # If all operations failed, raise an error
    check_batch_deletion_response(
        result, include_cleanup_result or continue_on_external_engine_failure
    )

    # Trigger KB summary update ONCE for each affected KB after all deletions complete
    if kb_ids:
        logger.info(
            f"[KnowledgeAPI] Scheduling KB summary updates after batch deletion: "
            f"kb_ids={kb_ids}, deleted_count={result.success_count}"
        )
        schedule_kb_summary_updates_after_deletion(
            background_tasks,
            kb_ids=kb_ids,
            user_id=current_user.id,
            user_name=current_user.user_name,
        )

    return result


# ============== Knowledge Folder Endpoints ==============


@router.post(
    "/{knowledge_base_id}/folders",
    response_model=KnowledgeFolderResponse,
    status_code=status.HTTP_201_CREATED,
)
@trace_sync("create_folder", "knowledge.api")
def create_folder(
    knowledge_base_id: int,
    data: KnowledgeFolderCreate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeFolderResponse:
    """Create a new folder in a knowledge base."""
    try:
        return KnowledgeFolderService.create_folder(
            db=db,
            knowledge_base_id=knowledge_base_id,
            user_id=current_user.id,
            data=data,
        )
    except ValueError as e:
        _raise_document_detail_http_error(e)


@router.get(
    "/{knowledge_base_id}/folders",
    response_model=list[KnowledgeFolderResponse],
)
@trace_sync("get_folder_tree", "knowledge.api")
def get_folder_tree(
    knowledge_base_id: int,
    origin: Optional[ContentOrigin] = Query(
        default=None,
        description="Filter folders by content origin",
    ),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> List[KnowledgeFolderResponse]:
    """Get the full folder tree for a knowledge base."""
    try:
        return KnowledgeFolderService.get_folder_tree(
            db=db,
            knowledge_base_id=knowledge_base_id,
            user_id=current_user.id,
            content_origin=origin.value if origin is not None else None,
        )
    except ValueError as e:
        _raise_document_detail_http_error(e)


@router.put(
    "/{knowledge_base_id}/folders/{folder_id}",
    response_model=KnowledgeFolderResponse,
)
def update_folder(
    knowledge_base_id: int,
    folder_id: int,
    data: KnowledgeFolderUpdate,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeFolderResponse:
    """Update a folder (rename and/or move)."""
    try:
        return KnowledgeFolderService.update_folder(
            db=db,
            folder_id=folder_id,
            user_id=current_user.id,
            data=data,
            knowledge_base_id=knowledge_base_id,
        )
    except ValueError as e:
        _raise_document_detail_http_error(e)


@router.delete(
    "/{knowledge_base_id}/folders/{folder_id}",
)
@trace_sync("delete_folder", "knowledge.api")
def delete_folder(
    knowledge_base_id: int,
    folder_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> Dict:
    """Delete a folder and move its documents to root level."""
    try:
        result = KnowledgeFolderService.delete_folder(
            db=db,
            folder_id=folder_id,
            user_id=current_user.id,
            knowledge_base_id=knowledge_base_id,
        )
        return result
    except ValueError as e:
        _raise_document_detail_http_error(e)


# ============== Document Move Endpoint ==============


@document_router.put(
    "/{document_id}/move",
    response_model=KnowledgeDocumentResponse,
)
@trace_sync("move_document", "knowledge.api")
def move_document(
    document_id: int,
    data: DocumentMoveRequest,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
) -> KnowledgeDocumentResponse:
    """Move a document to a different folder (0 = root level)."""
    try:
        doc = KnowledgeFolderService.move_document(
            db=db,
            document_id=document_id,
            folder_id=data.folder_id,
            user_id=current_user.id,
        )
        return KnowledgeDocumentResponse.model_validate(doc)
    except ValueError as e:
        _raise_document_detail_http_error(e)


@document_router.post("/batch/enable", response_model=BatchOperationResult)
@trace_sync("batch_enable_documents", "knowledge.api")
def batch_enable_documents(
    data: BatchDocumentIds,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Batch enable multiple documents.

    Enables all specified documents that the user has permission to update.
    Returns a summary of successful and failed operations.
    Raises 403 if all operations fail due to permission issues.
    """
    result = KnowledgeService.batch_enable_documents(
        db=db,
        document_ids=data.document_ids,
        user_id=current_user.id,
    )
    add_span_event(
        "knowledge.documents.batch_enabled",
        {
            "success_count": str(result.success_count),
            "failed_count": str(result.failed_count),
            "user_id": str(current_user.id),
        },
    )
    # If all operations failed, raise an error
    if result.success_count == 0 and result.failed_count > 0:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only Owner or Maintainer can update documents in this knowledge base",
        )
    return result


@document_router.post("/batch/disable", response_model=BatchOperationResult)
@trace_sync("batch_disable_documents", "knowledge.api")
def batch_disable_documents(
    data: BatchDocumentIds,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Batch disable multiple documents.

    Disables all specified documents that the user has permission to update.
    Returns a summary of successful and failed operations.
    Raises 403 if all operations fail due to permission issues.
    """
    result = KnowledgeService.batch_disable_documents(
        db=db,
        document_ids=data.document_ids,
        user_id=current_user.id,
    )
    add_span_event(
        "knowledge.documents.batch_disabled",
        {
            "success_count": str(result.success_count),
            "failed_count": str(result.failed_count),
            "user_id": str(current_user.id),
        },
    )
    # If all operations failed, raise an error
    if result.success_count == 0 and result.failed_count > 0:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only Owner or Maintainer can update documents in this knowledge base",
        )
    return result


# ============== QA History Endpoints ==============


qa_history_router = APIRouter()


@qa_history_router.get("", response_model=QAHistoryResponse)
@trace_sync("get_qa_history", "knowledge.api")
def get_qa_history(
    start_time: datetime = Query(
        ...,
        description="Query start time (ISO 8601 format)",
    ),
    end_time: datetime = Query(
        ...,
        description="Query end time (ISO 8601 format)",
    ),
    user_id: Optional[int] = Query(
        default=None,
        description="Filter by user ID (admin only, ignored for non-admin users)",
    ),
    page: int = Query(
        default=1,
        ge=1,
        description="Page number (default: 1)",
    ),
    page_size: int = Query(
        default=20,
        ge=1,
        le=100,
        description="Number of items per page (default: 20, max: 100)",
    ),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Query knowledge base QA history based on time range.

    Returns user questions, assistant answers, vector search results,
    and knowledge base configuration information.

    - **start_time**: Query start time (ISO 8601 format, required)
    - **end_time**: Query end time (ISO 8601 format, required)
    - **user_id**: Filter by user ID (admin only; non-admin users can only query their own history)
    - **page**: Page number (default: 1)
    - **page_size**: Items per page (default: 20, max: 100)

    Note: Maximum query time range is 30 days.

    Authorization:
    - Admin users can query any user's history by specifying user_id,
      or query all users' history when user_id is None.
    - Non-admin users can only query their own history (user_id parameter is ignored).
    """
    # Enforce authorization: non-admin users can only query their own history
    if current_user.role != "admin":
        effective_user_id = current_user.id
    else:
        # Admin can query specific user or all users (when user_id is None)
        effective_user_id = user_id

    try:
        return knowledge_base_qa_service.get_qa_history(
            db=db,
            start_time=start_time,
            end_time=end_time,
            user_id=effective_user_id,
            page=page,
            page_size=page_size,
        )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(e),
        ) from e


# ============== Summary Endpoints ==============

summary_router = APIRouter()


@summary_router.get("/{kb_id}/summary")
@trace_async("get_kb_summary", "knowledge.api")
async def get_kb_summary(
    kb_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get knowledge base summary.

    Returns the summary information for a knowledge base including:
    - short_summary: Brief overview (50-100 characters)
    - long_summary: Detailed description (up to 500 characters)
    - topics: List of core topic tags
    - status: Summary generation status
    """
    from app.schemas.summary import KnowledgeBaseSummaryResponse
    from app.services.knowledge import get_summary_service

    # Validate KB access permission
    kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, current_user.id)
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )

    summary_service = get_summary_service(db)
    summary = await summary_service.get_kb_summary(kb_id)
    return KnowledgeBaseSummaryResponse(kb_id=kb_id, summary=summary)


@summary_router.put("/{kb_id}/summary")
@trace_async("update_kb_summary", "knowledge.api")
async def update_kb_summary(
    kb_id: int,
    data: KnowledgeBaseSummaryUpdateRequest,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """Manually update knowledge base summary."""
    from app.schemas.summary import KnowledgeBaseSummaryResponse
    from app.services.knowledge import get_summary_service

    kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, current_user.id)
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )
    if not KnowledgeService.can_manage_knowledge_base(db, kb_id, current_user.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to update knowledge base summary",
        )

    summary_service = get_summary_service(db)
    summary = await summary_service.update_kb_manual_summary(
        kb_id=kb_id,
        user_id=current_user.id,
        user_name=current_user.user_name,
        content=data.long_summary,
    )
    return KnowledgeBaseSummaryResponse(kb_id=kb_id, summary=summary)


@summary_router.post("/{kb_id}/summary/reset")
@trace_async("reset_kb_summary", "knowledge.api")
async def reset_kb_summary(
    kb_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """Reset manual knowledge base summary and fall back to AI summary."""
    from app.schemas.summary import KnowledgeBaseSummaryResponse
    from app.services.knowledge import get_summary_service

    kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, current_user.id)
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )
    if not KnowledgeService.can_manage_knowledge_base(db, kb_id, current_user.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not have permission to reset knowledge base summary",
        )

    summary_service = get_summary_service(db)
    summary = await summary_service.reset_kb_manual_summary(kb_id)
    return KnowledgeBaseSummaryResponse(kb_id=kb_id, summary=summary)


@summary_router.post("/{kb_id}/summary/refresh")
@trace_async("refresh_kb_summary", "knowledge.api")
async def refresh_kb_summary(
    kb_id: int,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Manually refresh knowledge base summary.

    Triggers regeneration of the knowledge base summary based on
    aggregated document summaries. Runs in background.
    """
    from app.schemas.summary import SummaryRefreshResponse

    # Validate KB access permission
    kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, current_user.id)
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )

    kb_spec = (kb.json or {}).get("spec", {})
    if not kb_spec.get("summaryEnabled"):
        return SummaryRefreshResponse(
            message="Summary generation is disabled",
            status="skipped",
        )

    # Run in background, return immediately
    background_tasks.add_task(
        _run_kb_summary_refresh, kb_id, current_user.id, current_user.user_name
    )

    return SummaryRefreshResponse(
        message="Summary refresh started",
        status="generating",
    )


@summary_router.get(
    "/{kb_id}/documents/{doc_id}/detail", response_model=DocumentDetailResponse
)
@trace_async("get_document_detail", "knowledge.api")
async def get_document_detail(
    kb_id: int,
    doc_id: int,
    include_content: bool = Query(
        default=True, description="Include document content in response"
    ),
    include_summary: bool = Query(
        default=True, description="Include document summary in response"
    ),
    offset: int = Query(
        default=0, ge=0, description="Content read offset (for pagination)"
    ),
    limit: int = Query(
        default=MAX_DOCUMENT_READ_LIMIT,
        ge=1,
        le=MAX_DOCUMENT_READ_LIMIT,
        description=f"Content read limit (max: {MAX_DOCUMENT_READ_LIMIT})",
    ),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get document detail including content and summary.

    Query parameters:
    - include_content: Whether to include extracted text content (default: true)
    - include_summary: Whether to include AI-generated summary (default: true)
    - offset: Content read offset for pagination (default: 0)
    - limit: Maximum characters to return (default: 100000, max: 100000)

    Returns:
    - document_id: Document ID
    - content: Extracted text content (if include_content=true)
    - content_length: Total length of content in characters (if include_content=true)
    - truncated: Whether more content is available (if include_content=true)
    - summary: Document summary object (if include_summary=true)
    """
    from app.models.knowledge import KnowledgeDocument

    _validate_knowledge_base_access_or_raise(
        db,
        knowledge_base_id=kb_id,
        user=current_user,
    )

    document = (
        db.query(KnowledgeDocument)
        .filter(
            KnowledgeDocument.id == doc_id,
            KnowledgeDocument.kind_id == kb_id,
        )
        .first()
    )
    if not document:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Document not found in the specified knowledge base",
        )

    try:
        return await knowledge_orchestrator.get_document_detail(
            db=db,
            user=current_user,
            document_id=doc_id,
            include_content=include_content,
            include_summary=include_summary,
            offset=offset,
            limit=limit,
        )
    except ValueError as error:
        _raise_document_detail_http_error(error)


@summary_router.get("/{kb_id}/documents/{doc_id}/summary")
@trace_async("get_document_summary", "knowledge.api")
async def get_document_summary(
    kb_id: int,
    doc_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get document summary.

    Returns the summary information for a document including:
    - short_summary: Brief overview (50-100 characters)
    - long_summary: Detailed description (up to 500 characters)
    - topics: List of topic tags
    - meta_info: Extracted metadata
    - status: Summary generation status
    """
    from app.models.knowledge import KnowledgeDocument
    from app.schemas.summary import DocumentSummaryResponse
    from app.services.knowledge import get_summary_service

    # Validate KB access permission first
    kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, current_user.id)
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )

    # Validate document belongs to the specified knowledge base
    document = (
        db.query(KnowledgeDocument)
        .filter(
            KnowledgeDocument.id == doc_id,
            KnowledgeDocument.kind_id == kb_id,
        )
        .first()
    )
    if not document:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Document not found in the specified knowledge base",
        )

    summary_service = get_summary_service(db)
    summary = await summary_service.get_document_summary(doc_id)
    return DocumentSummaryResponse(document_id=doc_id, summary=summary)


@summary_router.post("/{kb_id}/documents/{doc_id}/summary/refresh")
@trace_async("refresh_document_summary", "knowledge.api")
async def refresh_document_summary(
    kb_id: int,
    doc_id: int,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Manually refresh document summary.

    Triggers regeneration of the document summary. Runs in background.
    """
    from app.models.knowledge import KnowledgeDocument
    from app.schemas.summary import SummaryRefreshResponse

    # Validate KB access permission first
    kb, has_access = KnowledgeService.get_knowledge_base(db, kb_id, current_user.id)
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this knowledge base",
        )

    # Validate document belongs to the specified knowledge base
    document = (
        db.query(KnowledgeDocument)
        .filter(
            KnowledgeDocument.id == doc_id,
            KnowledgeDocument.kind_id == kb_id,
        )
        .first()
    )
    if not document:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Document not found in the specified knowledge base",
        )

    # Run in background, return immediately
    background_tasks.add_task(
        _run_document_summary_refresh, doc_id, current_user.id, current_user.user_name
    )

    return SummaryRefreshResponse(
        message="Summary refresh started",
        status="generating",
    )


# ============== Background Tasks ==============


@trace_async("kb_summary_refresh_background", "knowledge.worker")
async def _run_kb_summary_refresh(kb_id: int, user_id: int, user_name: str):
    """Background task wrapper for KB summary refresh."""
    from app.services.knowledge import get_summary_service

    add_span_event(
        "kb.summary.refresh.started",
        {
            "kb_id": str(kb_id),
            "user_id": str(user_id),
        },
    )

    # Create new session for background task
    new_db = SessionLocal()
    try:
        summary_service = get_summary_service(new_db)
        await summary_service.refresh_kb_summary(kb_id, user_id, user_name)
        add_span_event(
            "kb.summary.refresh.completed",
            {
                "kb_id": str(kb_id),
            },
        )
    except Exception as e:
        logger.exception(f"Failed to refresh KB summary for kb_id={kb_id}")
        add_span_event(
            "kb.summary.refresh.failed",
            {
                "kb_id": str(kb_id),
                "error": str(e),
            },
        )
    finally:
        new_db.close()


@trace_async("document_summary_refresh_background", "knowledge.worker")
async def _run_document_summary_refresh(doc_id: int, user_id: int, user_name: str):
    """Background task wrapper for document summary refresh."""
    from app.services.knowledge import get_summary_service

    add_span_event(
        "document.summary.refresh.started",
        {
            "doc_id": str(doc_id),
            "user_id": str(user_id),
        },
    )

    # Create new session for background task
    new_db = SessionLocal()
    try:
        summary_service = get_summary_service(new_db)
        await summary_service.refresh_document_summary(doc_id, user_id, user_name)
        add_span_event(
            "document.summary.refresh.completed",
            {
                "doc_id": str(doc_id),
            },
        )
    except Exception as e:
        logger.exception(f"Failed to refresh document summary for doc_id={doc_id}")
        add_span_event(
            "document.summary.refresh.failed",
            {
                "doc_id": str(doc_id),
                "error": str(e),
            },
        )
    finally:
        new_db.close()


# ============== Chunk Management Endpoints ==============


@document_router.get("/{document_id}/chunks")
@trace_sync("list_document_chunks", "knowledge.api")
def list_document_chunks(
    document_id: int,
    page: int = Query(1, ge=1, description="Page number"),
    page_size: int = Query(20, ge=1, le=100, description="Page size"),
    search: Optional[str] = Query(None, description="Search keyword"),
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    List chunks for a document with pagination and optional search.

    Returns paginated chunk list with content and metadata.
    """
    from app.models.knowledge import KnowledgeDocument
    from app.schemas.knowledge import ChunkItem, ChunkListResponse

    # Get document with access check
    document = (
        db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document_id).first()
    )

    if not document:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Document not found",
        )

    # Check access permission via knowledge base
    kb, has_access = KnowledgeService.get_knowledge_base(
        db=db,
        knowledge_base_id=document.kind_id,
        user_id=current_user.id,
    )
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this document",
        )

    # Get chunks from document
    chunks_data = document.chunks or {}
    all_items = chunks_data.get("items", [])

    # Apply search filter if provided
    if search:
        search_lower = search.lower()
        all_items = [
            item
            for item in all_items
            if search_lower in item.get("content", "").lower()
        ]

    # Pagination
    total = len(all_items)
    start = (page - 1) * page_size
    end = start + page_size
    paginated_items = all_items[start:end]

    return ChunkListResponse(
        total=total,
        page=page,
        page_size=page_size,
        items=[ChunkItem(**item) for item in paginated_items],
        splitter_type=chunks_data.get("splitter_type"),
        splitter_subtype=chunks_data.get("splitter_subtype"),
        qa_pair_count=chunks_data.get("qa_pair_count", 0),
    )


@document_router.get("/{document_id}/chunks/{chunk_index}")
@trace_sync("get_document_chunk", "knowledge.api")
def get_document_chunk(
    document_id: int,
    chunk_index: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get a single chunk by index.

    Returns full chunk content for citation hover display.
    """
    from app.models.knowledge import KnowledgeDocument
    from app.schemas.knowledge import ChunkResponse

    # Get document
    document = (
        db.query(KnowledgeDocument).filter(KnowledgeDocument.id == document_id).first()
    )

    if not document:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Document not found",
        )

    # Check access permission via knowledge base
    kb, has_access = KnowledgeService.get_knowledge_base(
        db=db,
        knowledge_base_id=document.kind_id,
        user_id=current_user.id,
    )
    if not kb:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Knowledge base not found",
        )
    if not has_access:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access denied to this document",
        )

    # Get chunk by index
    chunks_data = document.chunks or {}
    items = chunks_data.get("items", [])

    # Find chunk by index
    chunk = None
    for item in items:
        if item.get("index") == chunk_index:
            chunk = item
            break

    if not chunk:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Chunk with index {chunk_index} not found",
        )

    return ChunkResponse(
        index=chunk.get("index", chunk_index),
        content=chunk.get("content", ""),
        token_count=chunk.get("token_count", 0),
        document_name=document.name,
        document_id=document.id,
        kb_id=document.kind_id,
    )
