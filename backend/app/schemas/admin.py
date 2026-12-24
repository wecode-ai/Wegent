# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Administration schemas for retrievers and Code Wiki."""

from datetime import datetime
from typing import List, Optional

from pydantic import BaseModel, Field


class CodeWikiGenerationStrategyPolicyItem(BaseModel):
    """One selectable Code Wiki strategy as an administrator configures it."""

    id: str = Field(..., min_length=1, max_length=64)
    enabled: bool
    team_name: str = Field(..., min_length=1, max_length=100)
    team_namespace: str = Field("default", min_length=1, max_length=100)
    display_name: str = ""
    description: str = ""


class CodeWikiGenerationPolicyConfigResponse(BaseModel):
    """Administrator-visible policy and the version used for audit/debugging."""

    version: int
    configured: bool
    default_strategy: str
    strategies: List[CodeWikiGenerationStrategyPolicyItem]


class CodeWikiGenerationPolicyConfigUpdate(BaseModel):
    """Replace the selectable portion of the Code Wiki generation policy."""

    default_strategy: str = Field(..., min_length=1, max_length=64)
    strategies: List[CodeWikiGenerationStrategyPolicyItem] = Field(..., min_length=1)

    class Config:
        from_attributes = True


class PublicRetrieverResponse(BaseModel):
    """Public retriever response model"""

    id: int
    name: str
    namespace: str
    displayName: Optional[str] = None
    storageType: str
    description: Optional[str] = None
    retriever_json: dict = Field(..., alias="json", serialization_alias="json")
    is_active: bool
    created_at: datetime
    updated_at: datetime

    class Config:
        from_attributes = True
        populate_by_name = True


class PublicRetrieverListResponse(BaseModel):
    """Public retriever list response model"""

    total: int
    items: List[PublicRetrieverResponse]
