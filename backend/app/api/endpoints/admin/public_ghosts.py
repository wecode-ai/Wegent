# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin public ghost management endpoints."""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from pydantic import ValidationError
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.security import get_admin_user
from app.models.kind import Kind
from app.models.user import User
from app.schemas.admin import (
    PublicGhostCreate,
    PublicGhostListResponse,
    PublicGhostResponse,
    PublicGhostUpdate,
)
from app.schemas.kind import BaseGhostRef
from app.services.knowledge.public_bindings import (
    get_public_ghost_knowledge_refs,
    validate_public_knowledge_bindings,
)
from app.services.public_bot_ghosts import (
    ghost_json_with_owner,
    ghost_owner_id,
    ghost_references,
    has_ghost_references,
    public_ghost_id,
)
from app.services.readers import KindType, kindReader

router = APIRouter()


def _with_validated_bindings(db: Session, ghost_json: dict) -> dict:
    refs = validate_public_knowledge_bindings(
        db, get_public_ghost_knowledge_refs(ghost_json)
    )
    if refs is None:
        return ghost_json
    return {
        **ghost_json,
        "spec": {**ghost_json["spec"], "defaultKnowledgeBaseRefs": refs},
    }


def _validate_base_ghost(
    db: Session, ghost_json: dict, ghost: Kind | None = None
) -> None:
    spec = ghost_json.get("spec", {})
    base_ref = spec.get("baseGhostRef")
    if base_ref is None:
        return
    try:
        reference = BaseGhostRef.model_validate(base_ref)
    except ValidationError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid base Ghost reference."
        ) from exc
    if reference.user_id != 0:
        raise HTTPException(status_code=400, detail="A system base Ghost is required.")
    resolved = kindReader.get_by_name_and_namespace(
        db, reference.user_id, KindType.GHOST, reference.namespace, reference.name
    )
    current = (
        db.query(Kind.id, Kind.json)
        .filter(
            Kind.id == resolved.id,
            Kind.user_id == 0,
            Kind.is_active.is_(True),
            Kind.name == reference.name,
            Kind.namespace == reference.namespace,
        )
        .with_for_update()
        .first()
        if resolved
        else None
    )
    if current is None or (ghost is not None and current.id == ghost.id):
        raise HTTPException(
            status_code=400, detail="The referenced base Ghost is unavailable."
        )
    if (current.json.get("spec") or {}).get("baseGhostRef") is not None:
        raise HTTPException(
            status_code=400, detail="Nested base Ghost inheritance is not supported."
        )
    if ghost is not None:
        _, descendants = ghost_references(db, ghost)
        if (
            descendants.with_entities(Kind.id).with_for_update(read=True).first()
            is not None
        ):
            raise HTTPException(
                status_code=409,
                detail="A base Ghost cannot inherit while it is referenced.",
            )


def _get_ghost_display_name(ghost: Kind) -> Optional[str]:
    """Extract displayName from ghost json metadata."""
    if ghost.json and isinstance(ghost.json, dict):
        metadata = ghost.json.get("metadata", {})
        if isinstance(metadata, dict):
            display_name = metadata.get("displayName")
            if display_name and display_name != ghost.name:
                return display_name
    return None


def _get_ghost_description(ghost: Kind) -> Optional[str]:
    """Extract description from ghost json spec."""
    if ghost.json and isinstance(ghost.json, dict):
        spec = ghost.json.get("spec", {})
        if isinstance(spec, dict):
            return spec.get("description")
    return None


def _ghost_to_response(ghost: Kind) -> PublicGhostResponse:
    """Convert Kind model to PublicGhostResponse."""
    return PublicGhostResponse(
        id=ghost.id,
        name=ghost.name,
        namespace=ghost.namespace,
        display_name=_get_ghost_display_name(ghost),
        description=_get_ghost_description(ghost),
        ghost_json=ghost.json,
        is_active=ghost.is_active,
        created_at=ghost.created_at,
        updated_at=ghost.updated_at,
    )


@router.get("/public-ghosts", response_model=PublicGhostListResponse)
async def list_public_ghosts(
    page: int = Query(1, ge=1),
    limit: int = Query(20, ge=1, le=1000),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Get list of all public ghosts with pagination
    """
    query = db.query(Kind).filter(Kind.user_id == 0, Kind.kind == "Ghost")
    total = query.count()

    # Apply SQL-level pagination
    paginated_ghosts = (
        query.order_by(Kind.updated_at.desc())
        .offset((page - 1) * limit)
        .limit(limit)
        .all()
    )

    return PublicGhostListResponse(
        total=total,
        items=[_ghost_to_response(ghost) for ghost in paginated_ghosts],
    )


@router.post(
    "/public-ghosts",
    response_model=PublicGhostResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_public_ghost(
    ghost_data: PublicGhostCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Create a new public ghost (admin only).
    """
    # Check if ghost with same name and namespace already exists
    existing_ghost = (
        db.query(Kind)
        .filter(
            Kind.user_id == 0,
            Kind.kind == "Ghost",
            Kind.name == ghost_data.name,
            Kind.namespace == ghost_data.namespace,
        )
        .first()
    )
    if existing_ghost:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Public ghost '{ghost_data.name}' already exists in namespace '{ghost_data.namespace}'",
        )

    ghost_json = _with_validated_bindings(db, ghost_data.ghost_json)
    _validate_base_ghost(db, ghost_json)
    new_ghost = Kind(
        user_id=0,
        kind="Ghost",
        name=ghost_data.name,
        namespace=ghost_data.namespace,
        json=ghost_json_with_owner(ghost_json, None),
        is_active=True,
    )
    db.add(new_ghost)
    db.commit()
    db.refresh(new_ghost)

    return _ghost_to_response(new_ghost)


@router.put("/public-ghosts/{ghost_id}", response_model=PublicGhostResponse)
async def update_public_ghost(
    ghost_data: PublicGhostUpdate,
    ghost_id: int = Path(..., description="Ghost ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Update a public ghost (admin only).
    """
    ghost = (
        db.query(Kind)
        .filter(Kind.id == ghost_id, Kind.user_id == 0, Kind.kind == "Ghost")
        .with_for_update()
        .first()
    )
    if not ghost:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Public ghost with id {ghost_id} not found",
        )

    target = (
        ghost.name if ghost_data.name is None else ghost_data.name,
        ghost.namespace if ghost_data.namespace is None else ghost_data.namespace,
    )
    if target != (ghost.name, ghost.namespace):
        target_id = public_ghost_id(db, target)
        if target_id is not None and target_id != ghost.id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Public ghost '{target[0]}' already exists in namespace '{target[1]}'",
            )
        if target_id != ghost.id and has_ghost_references(db, ghost):
            raise HTTPException(
                status_code=409, detail="The public Ghost is still referenced."
            )

    ghost_json = ghost_data.ghost_json
    if ghost_json is not None:
        ghost_json = _with_validated_bindings(db, ghost_json)
        _validate_base_ghost(db, ghost_json, ghost)
    elif ghost_data.is_active is True:
        validate_public_knowledge_bindings(
            db, get_public_ghost_knowledge_refs(ghost.json)
        )

    # Update fields
    if ghost_data.name is not None:
        ghost.name = ghost_data.name
    if ghost_data.namespace is not None:
        ghost.namespace = ghost_data.namespace
    if ghost_json is not None:
        ghost.json = ghost_json_with_owner(ghost_json, ghost_owner_id(ghost))
    if ghost_data.is_active is not None:
        ghost.is_active = ghost_data.is_active

    db.commit()
    db.refresh(ghost)

    return _ghost_to_response(ghost)


@router.delete("/public-ghosts/{ghost_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_public_ghost(
    ghost_id: int = Path(..., description="Ghost ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Delete a public ghost (admin only).
    Deletion is blocked if any public bots (active or inactive) reference this ghost.
    """
    ghost = (
        db.query(Kind)
        .filter(Kind.id == ghost_id, Kind.user_id == 0, Kind.kind == "Ghost")
        .with_for_update()
        .first()
    )
    if not ghost:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Public ghost with id {ghost_id} not found",
        )

    bots, descendants = ghost_references(db, ghost)
    references = (
        bots.with_entities(Kind.user_id, Kind.name).with_for_update(read=True).all()
    )
    bot_names = [ref.name for ref in references if ref.user_id == 0]
    if bot_names:
        names = ", ".join(bot_names)
        raise HTTPException(
            status_code=400,
            detail=f"Cannot delete ghost '{ghost.name}' because it is referenced by public bots: {names}",
        )
    if (
        references
        or descendants.with_entities(Kind.id).with_for_update(read=True).first()
        is not None
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot delete ghost '{ghost.name}' because it is still referenced.",
        )

    db.delete(ghost)
    db.commit()

    return None
