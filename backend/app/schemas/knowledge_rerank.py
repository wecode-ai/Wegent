# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Schemas for knowledge rerank policy configuration and availability."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator


class RerankModelRefInput(BaseModel):
    """Safe reference to a public rerank model resource."""

    model_config = ConfigDict(extra="forbid")
    id: int = Field(gt=0)
    name: str = Field(min_length=1, max_length=256)
    namespace: str = Field(default="default", min_length=1, max_length=256)

    @field_validator("name", "namespace")
    @classmethod
    def strip_text(cls, value: str) -> str:
        stripped = value.strip()
        if not stripped:
            raise ValueError("Model reference fields must not be blank")
        return stripped


class RerankModelRefView(RerankModelRefInput):
    """Publicly safe model reference with display name."""

    display_name: Optional[str] = None


class ApprovedRerankModelView(RerankModelRefView):
    """Stored approval and whether it still matches the current resource."""

    valid: bool = True
    reason: Optional[str] = None
    approved_at: Optional[str] = None


class AvailableRerankModelView(RerankModelRefView):
    """Admin-selectable public rerank model with approval state."""

    approved: bool = False
    approval_valid: bool = False
    usable: bool = False
    reason: Optional[str] = None


class KnowledgeRerankPolicyResponse(BaseModel):
    """Complete system policy view without endpoints or credentials."""

    version: int
    enabled: bool
    default_model: Optional[RerankModelRefView] = None
    default_model_valid: bool = False
    approved_models: list[ApprovedRerankModelView] = Field(default_factory=list)
    available_models: list[AvailableRerankModelView] = Field(default_factory=list)


class KnowledgeRerankPolicyUpdate(BaseModel):
    """Admin update of enabled state, default model and trusted model scope."""

    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool
    default_model: Optional[RerankModelRefInput] = None
    approved_models: list[RerankModelRefInput] = Field(
        default_factory=list, max_length=50
    )
    expected_version: Optional[int] = Field(default=None, ge=0)


class TeamRerankOptionsResponse(BaseModel):
    """Trusted model choices shown in the agent editor."""

    system_enabled: bool
    default_model: Optional[RerankModelRefView] = None
    default_model_valid: bool = False
    models: list[RerankModelRefView] = Field(default_factory=list)
