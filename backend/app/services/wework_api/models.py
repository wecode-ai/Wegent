# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Publish the same authorized model catalog as Wework."""

from sqlalchemy.orm import Session

from app.models.user import User
from app.services.model_aggregation_service import model_aggregation_service


def catalog(db: Session, user: User) -> list[dict]:
    """Return the visible, authorized Wework LLM catalog."""
    # Match the desktop catalog: the gateway adapts upstream model protocols.
    # Native Codex shell filtering would hide supported Anthropic/chat models.
    return model_aggregation_service.list_available_models(
        db=db,
        current_user=user,
        scope="all",
        include_config=False,
        model_category_type="llm",
        client_origin="wework",
    )


def model_identifier(model: dict) -> str:
    """Join one catalog entry into its `type:namespace:owner:name` identity."""
    return ":".join(
        str(model.get(key, ""))
        for key in ("type", "namespace", "resourceUserId", "name")
    )


def list_models(db: Session, user: User) -> dict:
    """Render the OpenAI-compatible model list for Wework clients."""
    return {
        "object": "list",
        "data": [
            {
                "id": model_identifier(model),
                "object": "model",
                "created": 0,
                "owned_by": model["type"],
                "name": model["name"],
            }
            for model in catalog(db, user)
        ],
    }
