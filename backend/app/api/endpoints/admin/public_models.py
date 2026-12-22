# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Admin public model management endpoints."""

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, status
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.api.router import standalone_route
from app.core.security import get_admin_user
from app.models.kind import Kind
from app.models.user import User
from app.schemas.admin import (
    PublicModelCreate,
    PublicModelListResponse,
    PublicModelResponse,
    PublicModelUpdate,
)
from app.services.adapters.public_model import (
    explicit_public_model_visibility,
    is_public_model_visible,
    with_public_model_visibility,
)
from app.services.model_embedding_dimension import (
    validate_embedding_dimension_declaration,
)

router = APIRouter()


def _get_display_name(model: Kind) -> str:
    """Extract displayName from model json, fallback to name."""
    if model.json and isinstance(model.json, dict):
        metadata = model.json.get("metadata", {})
        if isinstance(metadata, dict):
            display_name = metadata.get("displayName")
            if display_name:
                return display_name
    return model.name


def _get_is_advanced(model: Kind) -> bool:
    """Extract isAdvanced from model spec, default to False."""
    if model.json and isinstance(model.json, dict):
        spec = model.json.get("spec", {})
        if isinstance(spec, dict):
            return bool(spec.get("isAdvanced", False))
    return False


def _matches_search(model: Kind, search_term: str) -> bool:
    """Return whether the model name or display name contains the search term."""
    return (
        search_term in model.name.lower()
        or search_term in _get_display_name(model).lower()
    )


def _model_to_response(model: Kind) -> PublicModelResponse:
    """Convert Kind model to PublicModelResponse."""
    display_name = _get_display_name(model)
    return PublicModelResponse(
        id=model.id,
        name=model.name,
        namespace=model.namespace,
        display_name=display_name if display_name != model.name else None,
        model_json=model.json,
        is_active=model.is_active,
        is_visible=is_public_model_visible(model.json),
        is_advanced=_get_is_advanced(model),
        created_at=model.created_at,
        updated_at=model.updated_at,
    )


# @standalone_route(router.get("/public-models", response_model=PublicModelListResponse))
async def list_public_models(
    page: int = Query(1, ge=1),
    limit: int = Query(20, ge=1, le=1000),
    search: Optional[str] = Query(
        None, description="Case-insensitive filter on model name or display name"
    ),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Get public models with pagination, sorted by displayName.

    The optional search term filters models whose name or display name contains it
    (case-insensitive); the total reflects the filtered result set.
    """
    models = (
        db.query(Kind)
        .filter(Kind.user_id == 0, Kind.kind == "Model", Kind.namespace == "default")
        .all()
    )

    search_term = search.strip().lower() if search else ""
    if search_term:
        models = [model for model in models if _matches_search(model, search_term)]

    # Sort models by displayName (case-insensitive)
    sorted_models = sorted(models, key=lambda m: _get_display_name(m).lower())

    # Apply pagination after sorting
    start_idx = (page - 1) * limit
    end_idx = start_idx + limit

    return PublicModelListResponse(
        total=len(sorted_models),
        items=[_model_to_response(model) for model in sorted_models[start_idx:end_idx]],
    )


# @standalone_route(
#     router.post(
#         "/public-models",
#         response_model=PublicModelResponse,
#         status_code=status.HTTP_201_CREATED,
#     )
# )
async def create_public_model(
    model_data: PublicModelCreate,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Create a new public model (admin only)
    """
    # Check if model with same name and namespace already exists
    existing_model = (
        db.query(Kind)
        .filter(
            Kind.user_id == 0,
            Kind.kind == "Model",
            Kind.name == model_data.name,
            Kind.namespace == model_data.namespace,
        )
        .first()
    )
    if existing_model:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Public model '{model_data.name}' already exists in namespace '{model_data.namespace}'",
        )

    validate_embedding_dimension_declaration(
        spec=model_data.model_json.get("spec") or {},
        stored_spec=None,
        name=model_data.name,
    )

    is_visible = (
        model_data.is_visible
        if model_data.is_visible is not None
        else is_public_model_visible(model_data.model_json)
    )
    new_model = Kind(
        user_id=0,
        kind="Model",
        name=model_data.name,
        namespace=model_data.namespace,
        json=with_public_model_visibility(model_data.model_json, is_visible),
        is_active=True,
    )
    db.add(new_model)
    db.commit()
    db.refresh(new_model)

    return _model_to_response(new_model)


# @standalone_route(
#     router.put("/public-models/{model_id}", response_model=PublicModelResponse)
# )
async def update_public_model(
    model_data: PublicModelUpdate,
    model_id: int = Path(..., description="Model ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Update a public model (admin only)
    """
    model = (
        db.query(Kind)
        .filter(Kind.id == model_id, Kind.user_id == 0, Kind.kind == "Model")
        .first()
    )
    if not model:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Public model with id {model_id} not found",
        )

    stored_spec = model.json.get("spec") if isinstance(model.json, dict) else None

    # Check name uniqueness if being changed
    if model_data.name and model_data.name != model.name:
        namespace = model_data.namespace or model.namespace
        existing_model = (
            db.query(Kind)
            .filter(
                Kind.user_id == 0,
                Kind.kind == "Model",
                Kind.name == model_data.name,
                Kind.namespace == namespace,
            )
            .first()
        )
        if existing_model:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Public model '{model_data.name}' already exists in namespace '{namespace}'",
            )

    # Update fields
    if model_data.name is not None:
        model.name = model_data.name
    if model_data.namespace is not None:
        model.namespace = model_data.namespace
    if model_data.model_json is not None:
        validate_embedding_dimension_declaration(
            spec=model_data.model_json.get("spec") or {},
            stored_spec=stored_spec,
            name=model_data.name or model.name,
        )
        json_visibility = explicit_public_model_visibility(model_data.model_json)
        updated_visibility = (
            model_data.is_visible
            if model_data.is_visible is not None
            else (
                json_visibility
                if json_visibility is not None
                else is_public_model_visible(model.json)
            )
        )
        model.json = with_public_model_visibility(
            model_data.model_json,
            updated_visibility,
        )
    if model_data.is_active is not None:
        model.is_active = model_data.is_active
    if model_data.is_visible is not None:
        model.json = with_public_model_visibility(model.json, model_data.is_visible)
    if model_data.is_advanced is not None:
        updated_json = dict(model.json) if isinstance(model.json, dict) else {}
        if "spec" not in updated_json or not isinstance(updated_json.get("spec"), dict):
            updated_json["spec"] = {}
        else:
            updated_json["spec"] = dict(updated_json["spec"])
        updated_json["spec"]["isAdvanced"] = model_data.is_advanced
        model.json = updated_json

    db.commit()
    db.refresh(model)

    return _model_to_response(model)


# @standalone_route(
#     router.delete("/public-models/{model_id}", status_code=status.HTTP_204_NO_CONTENT)
# )
async def delete_public_model(
    model_id: int = Path(..., description="Model ID"),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_admin_user),
):
    """
    Delete a public model (admin only).
    Deletion is blocked if any public bots (active or inactive) reference this model.
    """
    model = (
        db.query(Kind)
        .filter(Kind.id == model_id, Kind.user_id == 0, Kind.kind == "Model")
        .first()
    )
    if not model:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Public model with id {model_id} not found",
        )

    # Check if any public bots (active or inactive) reference this model
    bots_using_model = (
        db.query(Kind)
        .filter(
            Kind.user_id == 0,
            Kind.kind == "Bot",
        )
        .all()
    )

    referencing_bots = []
    for bot in bots_using_model:
        # Defensive validation: ensure bot.json is a dict
        if not isinstance(bot.json, dict):
            continue
        spec = bot.json.get("spec", {})
        # Defensive validation: ensure spec is a dict
        if not isinstance(spec, dict):
            continue
        model_ref = spec.get("modelRef")
        # Defensive validation: ensure modelRef is a dict
        if not isinstance(model_ref, dict):
            continue
        if (
            model_ref.get("name") == model.name
            and model_ref.get("namespace", "default") == model.namespace
        ):
            referencing_bots.append(bot.name)

    if referencing_bots:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Cannot delete model '{model.name}' because it is referenced by public bots: {', '.join(referencing_bots)}",
        )

    db.delete(model)
    db.commit()

    return None
