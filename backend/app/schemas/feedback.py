# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Schemas for Wework feedback submissions."""

from typing import Annotated, Any, Literal

from pydantic import BaseModel, Field, PositiveInt


class FeedbackCreate(BaseModel):
    report_id: str = Field(min_length=1, max_length=64, pattern=r"^[A-Za-z0-9._-]+$")
    title: str = Field(min_length=1, max_length=255)
    description: str = Field(default="", max_length=20_000)
    context: dict[str, Any] = Field(default_factory=dict)


class FeedbackResponse(BaseModel):
    report_id: str
    project_id: str
    item_id: str
    duplicate: bool
    attachment_error: Literal["too_large", "failed", "unsupported"] | None = None


class FeedbackReporters(BaseModel):
    """Additional authenticated submitters for the configured feedback board."""

    mode: Literal["members", "authenticated", "selected"] = "members"
    user_ids: list[PositiveInt] = Field(default_factory=list)
    workspace_ids: list[Annotated[str, Field(pattern=r"^[1-9][0-9]{0,18}$")]] = Field(
        default_factory=list
    )
