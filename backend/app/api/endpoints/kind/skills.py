# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Skills API endpoints for managing Claude Code Skills
"""

import hashlib
import io
import json
import logging
import zipfile
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    Header,
    HTTPException,
    Query,
    Request,
    Security,
    UploadFile,
    status,
)
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

from app.api.dependencies import get_db
from app.core import security
from app.models.kind import Kind
from app.models.user import User
from app.schemas.kind import (
    GitBatchUpdateRequest,
    GitBatchUpdateResponse,
    GitImportRequest,
    GitImportResponse,
    GitScanResponse,
    GitSkillUpdateRequest,
    ObjectMeta,
    Skill,
    SkillList,
    SkillSource,
    SkillSpec,
)
from app.schemas.resource_library import ResourceLibraryPublicationUpdateRequest
from app.schemas.skill_binding import (
    SkillBindingResponse,
    SkillBindingUpdateRequest,
)
from app.services.adapters.public_skill import (
    public_skill_service,
    sanitize_skill_source,
)
from app.services.adapters.skill_kinds import skill_kinds_service
from app.services.auth import verify_skill_identity_token
from app.services.git_skill import git_skill_service
from app.services.marketplace_tag_service import marketplace_tag_service
from app.services.resource_library_service import resource_library_service
from app.services.skill_binding_policy import (
    SkillBindingPolicy,
    normalize_binding_groups,
)
from app.services.skill_binding_service import skill_binding_service

router = APIRouter(prefix="/kinds/skills")


class GroupSkillBindingBatchRequest(BaseModel):
    """Groups that should receive access to a Skill."""

    group_names: List[str] = Field(min_length=1, max_length=100)


def _release_read_transaction(db: Session) -> None:
    """Release read-only DB transactions before slow response streaming."""
    db.rollback()


def _is_runtime_skill_download(request: Request) -> bool:
    """Return whether a validated request uses an executor credential."""
    from app.core.auth_utils import is_api_key
    from app.services.auth.task_token import verify_task_token

    api_key = request.headers.get("X-API-Key", "")
    if api_key and is_api_key(api_key):
        return True

    authorization = request.headers.get("Authorization", "")
    token = authorization[7:] if authorization.startswith("Bearer ") else authorization
    return bool(
        token
        and (
            is_api_key(token)
            or verify_task_token(token)
            or verify_skill_identity_token(token)
        )
    )


def _ensure_system_skill_download_allowed(
    request: Request,
    current_user: User,
) -> None:
    """Restrict system Skill archives to admins and executor credentials."""
    if current_user.role == "admin" or _is_runtime_skill_download(request):
        return
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="System skills cannot be downloaded by individual users",
    )


def _extract_bearer_token(authorization: str, oauth2_token: Optional[str]) -> str:
    """Extract a bearer token from FastAPI auth sources."""
    if authorization.startswith("Bearer "):
        return authorization[7:]
    return oauth2_token or ""


def _get_current_user_or_skill_identity(
    db: Session = Depends(get_db),
    oauth2_token: Optional[str] = Security(security.oauth2_scheme_optional),
    authorization: str = Header(default="", include_in_schema=False),
) -> User:
    """
    Authenticate Skill package publishing requests.

    Supports the normal user JWT used by Settings and the skill runtime identity
    token used by Skill scripts. It intentionally does not accept generic task
    auth tokens.
    """
    token = _extract_bearer_token(authorization, oauth2_token)
    if not token:
        raise HTTPException(status_code=401, detail="Missing authentication token")

    try:
        return security.get_current_user(token=token, db=db)
    except HTTPException as jwt_error:
        token_info = verify_skill_identity_token(token)
        if not token_info:
            raise jwt_error

    user = db.query(User).filter(User.id == token_info.user_id).first()
    if not user or not user.is_active or user.user_name != token_info.user_name:
        raise HTTPException(status_code=401, detail="Could not validate credentials")

    return user


def _get_current_user_or_skill_query_identity(
    request: Request,
    db: Session = Depends(get_db),
    oauth2_token: Optional[str] = Security(security.oauth2_scheme_optional),
    x_api_key_security: Optional[str] = Security(security.api_key_header_optional),
    authorization: str = Header(default="", include_in_schema=False),
    x_api_key: str = Header(
        default="",
        alias="X-API-Key",
        include_in_schema=False,
    ),
) -> User:
    """Authenticate Skill read requests, including runtime Skill identity tokens."""
    try:
        return security.get_current_user_jwt_apikey_tasktoken(
            request=request,
            db=db,
            oauth2_token=oauth2_token,
            x_api_key_security=x_api_key_security,
            authorization=authorization,
            x_api_key=x_api_key,
        )
    except HTTPException as auth_error:
        token = _extract_bearer_token(authorization, oauth2_token)
        if not token:
            raise auth_error

        token_info = verify_skill_identity_token(token)
        if not token_info:
            raise auth_error

    user = db.query(User).filter(User.id == token_info.user_id).first()
    if not user or not user.is_active or user.user_name != token_info.user_name:
        raise HTTPException(status_code=401, detail="Could not validate credentials")

    return user


def _resolve_manageable_skill(
    db: Session, skill_id: int, current_user: User, action: str
) -> Kind:
    """
    Resolve a skill for management operations with unified permission checks.

    Permission rules:
    - Skill owner can manage
    - System admin can manage any skill
    - Group Owner/Maintainer can manage any skill in their group namespace
    """
    from app.services.group_permission import get_effective_role_in_group

    skill_kind = (
        db.query(Kind)
        .filter(
            Kind.id == skill_id,
            Kind.kind == "Skill",
            Kind.is_active == True,
        )
        .first()
    )

    if not skill_kind:
        raise HTTPException(status_code=404, detail="Skill not found")

    if skill_kind.user_id == current_user.id:
        return skill_kind

    if current_user.role == "admin":
        return skill_kind

    if skill_kind.namespace != "default":
        user_role = get_effective_role_in_group(
            db, current_user.id, skill_kind.namespace
        )
        if user_role and user_role.value in {"Owner", "Maintainer"}:
            return skill_kind

    raise HTTPException(
        status_code=403,
        detail=f"You don't have permission to {action} this skill",
    )


# Request/Response schemas for new endpoints
class PublicSkillCreate(BaseModel):
    """Schema for creating a public skill"""

    name: str
    description: str
    prompt: Optional[str] = None
    version: Optional[str] = None
    author: Optional[str] = None
    tags: Optional[List[str]] = None

    @field_validator("version", mode="before")
    @classmethod
    def validate_version(cls, v):
        """Convert float/int version to string to handle YAML parsing."""
        if v is None:
            return v
        return str(v)


class PublicSkillUpdate(BaseModel):
    """Schema for updating a public skill"""

    description: Optional[str] = None
    prompt: Optional[str] = None
    version: Optional[str] = None
    author: Optional[str] = None
    tags: Optional[List[str]] = None
    visible: Optional[bool] = None

    @field_validator("version", mode="before")
    @classmethod
    def validate_version(cls, v):
        """Convert float/int version to string to handle YAML parsing."""
        if v is None:
            return v
        return str(v)


class InvokeSkillRequest(BaseModel):
    """Schema for invoking a skill"""

    skill_name: str


class InvokeSkillResponse(BaseModel):
    """Schema for invoke skill response"""

    prompt: str


class ReferencedGhostResponse(BaseModel):
    """Schema for a Ghost that references a Skill."""

    id: int
    name: str
    namespace: str


class SkillReferencesResponse(BaseModel):
    """Schema for queried Skill references."""

    skill_id: int
    skill_name: str
    referenced_ghosts: List[ReferencedGhostResponse]


async def upload_skill(
    file: UploadFile = File(..., description="Skill ZIP package (max 10MB)"),
    name: str = Form(..., description="Skill name (unique)"),
    namespace: str = Form("default", description="Namespace"),
    current_user: User = Depends(_get_current_user_or_skill_identity),
    db: Session = Depends(get_db),
):
    """
    Upload and create a new Skill.

    The ZIP package must contain a skill folder as root directory with the following structure:
    ```
    my-skill.zip
      └── my-skill/
          ├── SKILL.md
          └── resources/
    ```

    The SKILL.md file must contain YAML frontmatter:
    ```
    ---
    description: "Skill description"
    version: "1.0.0"
    author: "Author name"
    tags: ["tag1", "tag2"]
    ---
    ```

    Requirements:
    - ZIP file must contain exactly one skill folder as root directory
    - Skill folder name must match the ZIP file name (without .zip extension)
    - SKILL.md must be located inside the skill folder
    """
    # Validate file type
    if not file.filename.endswith(".zip"):
        raise HTTPException(status_code=400, detail="File must be a ZIP package (.zip)")

    # Read file content
    file_content = await file.read()

    # Create skill using service
    skill = skill_kinds_service.create_skill(
        db=db,
        name=name.strip(),
        namespace=namespace,
        file_content=file_content,
        file_name=file.filename,
        user_id=current_user.id,
    )

    return skill


def list_skills(
    skip: int = Query(0, ge=0, description="Number of items to skip"),
    limit: int = Query(100, ge=1, le=100, description="Number of items to return"),
    namespace: str = Query(
        "default", description="Namespace filter (team namespace for group skills)"
    ),
    name: str = Query(None, description="Filter by skill name"),
    exact_match: bool = Query(
        False,
        description="If true, only search in the specified namespace (for upload check). "
        "If false, search with fallback: personal -> group -> task_owner -> public (for usage).",
    ),
    task_id: int = Query(
        None,
        description="Task ID for task-based authorization. "
        "If provided, also searches skills owned by the task owner.",
    ),
    binding_namespace: str | None = Query(None, description="Bot Skill binding target"),
    binding_bot_id: int | None = Query(None, ge=1),
    target_group_names: list[str] | None = Query(None, max_length=100),
    current_user: User = Depends(_get_current_user_or_skill_query_identity),
    db: Session = Depends(get_db),
):
    """
    Get current user's Skill list.

    If 'name' parameter is provided, returns only the skill with that name.

    Search behavior depends on 'exact_match':
    - exact_match=true: Only search in the specified namespace (used for upload duplicate check)
    - exact_match=false (default): Search with fallback order (used for skill usage):
      1. User's skill in default namespace (personal)
      2. Group-level skill in specified namespace (any user in that group, if namespace != 'default')
      3. Task owner's skill (if task_id provided and user is task member)
      4. Public skill (user_id=0)

    Task-based authorization:
    When task_id is provided, the API will also search for skills owned by the
    task owner. This enables shared team scenarios where user B executes a task
    using user A's team, and needs to find user A's private skills.
    Authorization is verified by checking if current_user is a member of the task.
    """
    if binding_namespace is not None or binding_bot_id is not None:
        from app.schemas.base_role import BaseRole
        from app.services.adapters.bot_kinds import bot_kinds_service

        if binding_bot_id is not None:
            bot = (
                db.query(Kind)
                .filter(
                    Kind.id == binding_bot_id,
                    Kind.kind == "Bot",
                    Kind.is_active.is_(True),
                )
                .first()
            )
            if bot is None:
                raise HTTPException(status_code=404, detail="Bot not found")
            bot_kinds_service._require_bot_permission(
                db, bot=bot, user_id=current_user.id, required_role=BaseRole.Developer
            )
            binding_namespace = bot.namespace or "default"
        binding_namespace = (binding_namespace or "").strip() or "default"
        normalize_binding_groups(db, current_user.id, [binding_namespace])
        groups = normalize_binding_groups(db, current_user.id, target_group_names)
        policy = SkillBindingPolicy.load(db, current_user.id, binding_namespace, groups)
        return SkillList(
            items=[
                skill_kinds_service.to_skill_option(skill)
                for skill in policy.list_skills(db, skip, limit)
            ]
        )

    if name:
        logger.info(
            f"[list_skills] Searching for skill: name={name}, namespace={namespace}, exact_match={exact_match}, user_id={current_user.id}"
        )
        if exact_match:
            # Exact match mode: only search in the specified namespace
            skill = skill_kinds_service.get_skill_by_name(
                db=db, name=name, namespace=namespace, user_id=current_user.id
            )
            logger.info(
                f"[list_skills] Exact match result: skill={skill.metadata.name if skill else None}"
            )
            return SkillList(items=[skill] if skill else [])

        # Fallback mode: search with priority order
        # 1. User's personal skill (default namespace)
        skill = skill_kinds_service.get_skill_by_name(
            db=db, name=name, namespace="default", user_id=current_user.id
        )

        # 2. Group-level skill (if namespace is not default)
        # Search ALL skills in the group namespace, not just current user's
        if not skill and namespace != "default":
            skill = skill_kinds_service.get_skill_by_name_in_namespace(
                db=db, name=name, namespace=namespace
            )

        # 3. Team owner's skill (if task_id provided)
        # This enables shared team scenarios where executor queries skills
        # owned by the original team owner
        if not skill and task_id:
            from app.schemas.kind import Task
            from app.services.task_member_service import task_member_service
            from app.stores.tasks import task_store

            # Verify current user is a member of the task (owner or group member)
            if task_member_service.is_member(db, task_id, current_user.id):
                # Get task to find the team owner
                from app.models.task import TaskResource

                task = task_store.get_task_by_states(
                    db,
                    task_id=task_id,
                    states=TaskResource.is_active_query(),
                )
                if task:
                    # Get team owner user_id from task's teamRef
                    task_crd = Task.model_validate(task.json)
                    team_owner_user_id = task_crd.spec.teamRef.user_id

                    # If teamRef.user_id is set and different from current user,
                    # search skill owned by team owner
                    if team_owner_user_id and team_owner_user_id != current_user.id:
                        skill = skill_kinds_service.get_skill_by_name(
                            db=db,
                            name=name,
                            namespace="default",
                            user_id=team_owner_user_id,
                        )

        # 4. Public skill (user_id=0)
        if not skill:
            skill = skill_kinds_service.get_skill_by_name(
                db=db, name=name, namespace="default", user_id=0
            )

        return SkillList(items=[skill] if skill else [])

    # List all skills
    skills = skill_kinds_service.list_skills(
        db=db, user_id=current_user.id, skip=skip, limit=limit, namespace=namespace
    )
    return skills


# ============================================================================
# Git Repository Import Endpoints (Personal Skills)
# NOTE: Static routes must be defined BEFORE dynamic routes like /{skill_id}
# ============================================================================


def batch_update_skills_from_git(
    request: GitBatchUpdateRequest,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Batch update multiple skills from their original Git repository sources.

    This endpoint optimizes the update process by:
    1. Grouping skills by their source repository
    2. Downloading each repository only once
    3. Updating all skills from the same repository in a single pass

    This is more efficient than calling update-from-git for each skill individually,
    especially when multiple skills come from the same repository.

    Supports both public and private repositories via:
    - URL embedded credentials in the original repo_url
    - Platform integration tokens configured in Settings

    Only skills that were imported from Git (source.type === 'git') can be updated.
    Skills that don't exist, are not from Git, or have incomplete source info will be skipped.

    Returns:
        GitBatchUpdateResponse with success, skipped, and failed lists
    """
    result = git_skill_service.batch_update_skills_from_git(
        skill_ids=request.skill_ids,
        user_id=current_user.id,
        db=db,
    )

    return GitBatchUpdateResponse(
        success=[
            {
                "id": s["id"],
                "name": s["name"],
                "version": s.get("version"),
                "source": s.get("source"),
            }
            for s in result.success
        ],
        skipped=[
            {
                "id": s["id"],
                "name": s.get("name"),
                "reason": s["reason"],
            }
            for s in result.skipped
        ],
        failed=[
            {
                "id": s["id"],
                "name": s.get("name"),
                "error": s["error"],
            }
            for s in result.failed
        ],
        total_success=len(result.success),
        total_skipped=len(result.skipped),
        total_failed=len(result.failed),
    )


# ============================================================================
# Public Skill Endpoints (System-level skills, admin only)
# NOTE: Static routes must be defined BEFORE dynamic routes like /{skill_id}
# ============================================================================


def download_public_skill(
    skill_id: int,
    request: Request,
    current_user: User = Depends(_get_current_user_or_skill_query_identity),
    db: Session = Depends(get_db),
):
    """
    Download a public Skill ckage.

    Validates that the skill_id corresponds to a public skill (user_id=0).
    Administrators and executor credentials can download public skills.
    """
    _ensure_system_skill_download_allowed(request, current_user)

    # Verify this is a public skill (user_id=0)
    skill = (
        db.query(Kind)
        .filter(
            Kind.id == skill_id,
            Kind.user_id == 0,
            Kind.kind == "Skill",
            Kind.is_active == True,  # noqa: E712
        )
        .first()
    )

    if not skill:
        raise HTTPException(status_code=404, detail="Public skill not found")

    # Get binary data using service with user_id=0
    binary_data = skill_kinds_service.get_skill_binary(
        db=db, skill_id=skill_id, user_id=0
    )
    if not binary_data:
        raise HTTPException(status_code=404, detail="Public skill binary not found")

    filename = f"{skill.name}.zip"
    encoded_filename = quote(filename, safe="")
    content_disposition = f"attachment; filename*=UTF-8''{encoded_filename}"
    _release_read_transaction(db)

    # Return as streaming response
    return StreamingResponse(
        io.BytesIO(binary_data),
        media_type="application/zip",
        headers={"Content-Disposition": content_disposition},
    )


# ============================================================================
# Public Skill Git Import Endpoints (Admin only)
# ============================================================================


# ============================================================================
# Invoke Skill Endpoint
# NOTE: Static routes must be defined BEFORE dynamic routes like /{skill_id}
# ============================================================================


# ============================================================================
# Skill Binding Endpoints
# NOTE: Static routes must be defined BEFORE dynamic routes like /{skill_id}
# ============================================================================


# ============================================================================
# Dynamic Skill Endpoints (with path parameter)
# NOTE: These routes MUST be defined AFTER all static routes to avoid
# path parameter matching static route names like "unified", "public", "invoke"
# ============================================================================


def get_skill(
    skill_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
    for_edit: bool = False,
):
    """Get owned Skill details or an authorized editor's metadata."""
    if for_edit:
        kind = _resolve_manageable_skill(db, skill_id, current_user, action="update")
        if kind.user_id == 0:
            raise HTTPException(
                status_code=403, detail="System skills use public management"
            )
        spec = kind.json.get("spec", {})
        description = spec.get("description")
        source = spec.get("source")
        editor_source = None
        if isinstance(source, dict):
            editor_source = SkillSource.model_validate(
                {
                    key: value
                    for key, value in sanitize_skill_source(source).items()
                    if isinstance(value, str)
                }
            )
        return Skill(
            metadata=ObjectMeta(
                name=kind.name,
                namespace=kind.namespace,
                labels={"id": str(kind.id), "user_id": str(kind.user_id)},
            ),
            spec=SkillSpec(
                description=description if isinstance(description, str) else "",
                source=editor_source,
            ),
        )
    skill = skill_kinds_service.get_skill_by_id(
        db=db, skill_id=skill_id, user_id=current_user.id
    )
    if not skill:
        raise HTTPException(status_code=404, detail="Skill not found")
    return skill


def remove_skill_references(
    skill_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Remove all Ghost references to this Skill.

    This allows the Skill to be deleted afterwards.
    Returns the count of removed references and affected Ghost names.
    """
    skill_kind = _resolve_manageable_skill(
        db=db,
        skill_id=skill_id,
        current_user=current_user,
        action="remove references from",
    )

    result = skill_kinds_service.remove_skill_references(
        db=db, skill_id=skill_id, user_id=skill_kind.user_id
    )
    return result


def remove_single_skill_reference(
    skill_id: int,
    ghost_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Remove a Skill reference from a single Ghost.

    Returns success status and the affected Ghost name.
    """
    skill_kind = _resolve_manageable_skill(
        db=db,
        skill_id=skill_id,
        current_user=current_user,
        action="remove references from",
    )

    result = skill_kinds_service.remove_single_skill_reference(
        db=db, skill_id=skill_id, ghost_id=ghost_id, user_id=skill_kind.user_id
    )
    return result


def get_skill_references(
    skill_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Query Ghost references for a Skill without deleting it.

    Permission rules are the same as other skill management operations.
    """
    skill_kind = _resolve_manageable_skill(
        db=db,
        skill_id=skill_id,
        current_user=current_user,
        action="inspect references for",
    )

    return skill_kinds_service.get_skill_references(
        db=db, skill_id=skill_id, user_id=skill_kind.user_id
    )


def update_skill_from_git(
    skill_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Update a skill from its original Git repository source.

    This endpoint is only available for skills that were imported from a Git repository.
    It will re-download the skill from the original repository and update the local copy.

    Returns:
        Dict with updated skill info including id, name, version, and source
    """
    skill_kind = _resolve_manageable_skill(
        db=db,
        skill_id=skill_id,
        current_user=current_user,
        action="update",
    )

    result = git_skill_service.update_skill_from_git(
        skill_id=skill_id,
        user_id=skill_kind.user_id,
        db=db,
    )
    return result


async def update_skill(
    skill_id: int,
    file: UploadFile = File(..., description="New Skill ZIP package (max 10MB)"),
    current_user: User = Depends(_get_current_user_or_skill_identity),
    db: Session = Depends(get_db),
):
    """
    Update Skill by uploading a new ZIP package.

    The ZIP package must contain a skill folder as root directory with the following structure:
    ```
    my-skill.zip
      └── my-skill/
          ├── SKILL.md
          └── resources/
    ```

    The Skill name and namespace cannot be changed.
    """
    # Validate file type
    if not file.filename.endswith(".zip"):
        raise HTTPException(status_code=400, detail="File must be a ZIP package (.zip)")

    # Read file content
    file_content = await file.read()

    # Update skill
    skill_kind = _resolve_manageable_skill(
        db=db,
        skill_id=skill_id,
        current_user=current_user,
        action="update",
    )

    skill = skill_kinds_service.update_skill(
        db=db,
        skill_id=skill_id,
        user_id=skill_kind.user_id,
        file_content=file_content,
        file_name=file.filename,
    )

    return skill


def delete_skill(
    skill_id: int,
    current_user: User = Depends(security.get_current_user),
    db: Session = Depends(get_db),
):
    """
    Delete Skill.

    Permission rules:
    - Users can delete their own skills
    - Group Owners/Maintainers can delete any skill in their group
    - System admins can delete any skill

    Returns 400 error if the Skill is referenced by any Ghost.
    """
    skill_kind = _resolve_manageable_skill(
        db=db,
        skill_id=skill_id,
        current_user=current_user,
        action="delete",
    )

    # Use the original user_id for deletion to bypass the service-level check
    skill_kinds_service.delete_skill(
        db=db, skill_id=skill_id, user_id=skill_kind.user_id
    )
    return None
