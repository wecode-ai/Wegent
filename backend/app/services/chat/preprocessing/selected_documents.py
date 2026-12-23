# SPDX-FileCopyrightText: 2025 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Compatibility import for existing chat preprocessing callers."""

from app.services.knowledge.selected_documents import (
    process_selected_documents_contexts,
)

__all__ = ["process_selected_documents_contexts"]
