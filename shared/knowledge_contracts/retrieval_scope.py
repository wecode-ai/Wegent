# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Domain-level retrieval scope contract shared by Backend and runtime."""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# The persisted key is also read by existing web refresh deployments.
INDEX_SERVED_GENERATION_KEY = "_web_index_served_generation"
INDEX_GENERATION_GUARD_KEY = "_index_generation_guard"
INDEX_GENERATION_CAPABILITY_HEADER = "X-Wegent-Index-Generation"


def guards_index_generation(config: dict | None) -> bool:
    """Only explicitly enrolled documents use generation-fenced storage writes."""
    if not isinstance(config, dict):
        return False
    return (
        config.get(INDEX_GENERATION_GUARD_KEY) is True
        or type(config.get(INDEX_SERVED_GENERATION_KEY)) is int
    )


class RetrievalScope(BaseModel):
    """Domain-level retrieval scope.

    This is intentionally minimal for now. Document IDs are business document
    IDs and must be compiled by storage backends into their native doc_ref
    filters instead of being represented as generic metadata conditions.
    """

    model_config = ConfigDict(extra="forbid")

    document_ids: list[int] | None = None

    @field_validator("document_ids")
    @classmethod
    def validate_document_ids(cls, value: list[int] | None) -> list[int] | None:
        """Validate and deduplicate document scope IDs."""
        if value is None:
            return None
        if not value:
            raise ValueError("document_ids must not be empty")
        if any(document_id < 1 for document_id in value):
            raise ValueError("document_ids must contain positive integers")
        return list(dict.fromkeys(value))


class StorageRetrievalScope(RetrievalScope):
    """Server-resolved storage scope; generations are never accepted from a caller."""

    served_generations: dict[int, int] = Field(default_factory=dict)

    @model_validator(mode="after")
    def require_document_scope(self) -> "StorageRetrievalScope":
        if self.served_generations and self.document_ids is None:
            raise ValueError("served_generations requires scoped document IDs")
        return self
