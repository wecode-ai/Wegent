# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Repository operations required to bind and refresh a Code Wiki."""

import logging
from abc import ABC, abstractmethod
from typing import Any

from shared.utils.crypto import decrypt_git_token, is_token_encrypted
from shared.utils.url_util import build_url


class RepositoryProvider(ABC):
    """Read repository metadata and history from a hosted or custom domain."""

    type: str
    domain: str
    api_base_url: str
    api_path: str

    def __init__(self) -> None:
        self.logger = logging.getLogger(type(self).__module__)

    def _get_api_base_url(self, git_domain: str) -> str:
        if not git_domain or git_domain == self.domain:
            return self.api_base_url
        return build_url(git_domain, self.api_path)

    @staticmethod
    def decrypt_token(token: str) -> str:
        return decrypt_git_token(token) if is_token_encrypted(token) else token

    def _log_domain_failure(
        self, action: str, git_domain: str, error: Exception
    ) -> None:
        """Log only the status and error class. Exception text can include credentials."""
        response = getattr(error, "response", None)
        status = getattr(response, "status_code", None)
        self.logger.warning(
            "Could not %s from %s domain %s (status=%s, error=%s)",
            action,
            self.type,
            git_domain or "unknown",
            status if status is not None else "none",
            type(error).__name__,
        )

    @abstractmethod
    def check_user_project_access(
        self, token: str, git_domain: str, project_path: str, /
    ) -> dict[str, Any]:
        """Check the full path from the source URL, never an independent project ID."""

    @abstractmethod
    def describe_repository(
        self, token: str, git_domain: str, repo_name: str
    ) -> dict[str, Any] | None:
        """Return visible metadata or None for both missing and private repositories."""

    @abstractmethod
    def get_default_branch_head(
        self, token: str, git_domain: str, repo_name: str
    ) -> dict[str, str]:
        """Return the default branch and its commit."""

    @abstractmethod
    def get_changed_files(
        self, token: str, git_domain: str, repo_name: str, base: str, head: str
    ) -> list[dict[str, str]] | None:
        """Return a complete diff or None if the extent of changes is unknown."""

    @abstractmethod
    def get_tracked_file_count(
        self, token: str, git_domain: str, repo_name: str, ref: str
    ) -> int | None:
        """Return a complete file count or None when the tree is incomplete."""
