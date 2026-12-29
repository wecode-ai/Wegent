# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for describing a repository before a wiki is bound to it.

The case worth pinning is the one the repository selector cannot reach: a public
repository the caller is not a member of. It never appears in the list the selector
draws from, and until this existed it could not be documented at all — a wiki more
closed than the repository it describes.
"""

from unittest.mock import patch

import pytest

from app.services.knowledge.code_wiki import resolution
from app.services.knowledge.code_wiki.resolution import resolve_repository
from app.services.knowledge.code_wiki.source import (
    SourceAccessDenied,
    SourceRepository,
)

PUBLIC = {
    "visibility": "public",
    "default_branch": "main",
    "name": "wecode-ai/Wegent",
    "description": "An agent operating system",
}


@pytest.fixture(autouse=True)
def _no_cache(monkeypatch):
    """The cache is an optimisation; these tests are about what is resolved."""
    monkeypatch.setattr(resolution, "_cached", lambda source, *, user_id: None)
    monkeypatch.setattr(
        resolution, "_remember", lambda source, *, user_id, resolved: None
    )


@pytest.fixture
def source() -> SourceRepository:
    return SourceRepository.from_url(
        "github", "https://github.com/wecode-ai/Wegent.git"
    )


def _with(token: str | None, described):
    """Patch the two collaborators: whose token, and what the provider answers."""
    provider = type("P", (), {"describe_repository": lambda self, **kw: described})()
    return (
        patch.object(
            resolution,
            "get_user_git_info",
            return_value={"token": token} if token else None,
        ),
        patch.object(resolution, "provider_for", return_value=provider),
    )


def test_a_public_repository_resolves_without_any_credential(source):
    """The selector only lists repositories the caller belongs to, so this is the
    only way a public repository can be documented at all."""
    git_info, provider = _with(None, PUBLIC)

    with git_info, provider:
        resolved = resolve_repository(db=None, user_id=1, source=source)

    assert resolved.exists is True
    assert resolved.visibility == "public"
    assert resolved.access == "public"
    assert resolved.default_branch == "main"
