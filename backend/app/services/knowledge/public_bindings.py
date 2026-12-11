# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Default knowledge binding validation for public Ghosts and Bots."""

from fastapi import HTTPException
from pydantic import TypeAdapter, ValidationError
from sqlalchemy.orm import Session

from app.schemas.kind import KnowledgeBaseDefaultRef
from app.services.knowledge.knowledge_visibility_query import (
    get_acl_accessible_knowledge_base_ids,
)

_KNOWLEDGE_REFS = TypeAdapter(list[KnowledgeBaseDefaultRef])


def validate_public_knowledge_bindings(
    db: Session, refs: object, *, additional_refs: object = None
) -> list[dict] | None:
    try:
        parsed = _KNOWLEDGE_REFS.validate_python(refs) if refs is not None else None
        additional = (
            _KNOWLEDGE_REFS.validate_python(additional_refs)
            if additional_refs is not None
            else []
        )
    except ValidationError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid default knowledge bases"
        ) from exc
    ids = {ref.id for ref in parsed or []}
    ids.update(ref.id for ref in additional)
    if (
        ids
        and get_acl_accessible_knowledge_base_ids(
            db, user_id=0, candidate_ids=list(ids)
        )
        != ids
    ):
        raise HTTPException(
            status_code=400,
            detail="Public bots can only bind organization knowledge bases",
        )
    return [ref.model_dump() for ref in parsed] if parsed is not None else None


def get_public_ghost_knowledge_refs(ghost_json: object) -> object:
    if not isinstance(ghost_json, dict):
        raise HTTPException(status_code=400, detail="Invalid public Ghost JSON")
    spec = ghost_json.get("spec", {})
    if not isinstance(spec, dict):
        raise HTTPException(status_code=400, detail="Invalid public Ghost spec")
    return spec.get("defaultKnowledgeBaseRefs")
