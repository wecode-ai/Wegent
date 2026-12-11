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


def validate_public_knowledge_bindings(db: Session, refs: object) -> list[dict] | None:
    if refs is None:
        return None
    try:
        parsed = _KNOWLEDGE_REFS.validate_python(refs)
    except ValidationError as exc:
        raise HTTPException(
            status_code=400, detail="Invalid default knowledge bases"
        ) from exc
    ids = {ref.id for ref in parsed}
    if not ids:
        return []
    public_ids = get_acl_accessible_knowledge_base_ids(
        db, user_id=0, candidate_ids=list(ids)
    )
    if public_ids != ids:
        raise HTTPException(
            status_code=400,
            detail="Public bots can only bind organization knowledge bases",
        )
    return [ref.model_dump() for ref in parsed]


def get_public_ghost_knowledge_refs(ghost_json: object) -> object:
    if not isinstance(ghost_json, dict):
        raise HTTPException(status_code=400, detail="Invalid public Ghost JSON")
    spec = ghost_json.get("spec", {})
    if not isinstance(spec, dict):
        raise HTTPException(status_code=400, detail="Invalid public Ghost spec")
    return spec.get("defaultKnowledgeBaseRefs")
