# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Git repository location and authentication for Code Wiki."""

from dataclasses import dataclass
from typing import TYPE_CHECKING, Optional

if TYPE_CHECKING:
    from app.services.git_skill.providers.base import GitRepoProvider


@dataclass
class RepoAuthInfo:
    """Authentication information for a repository."""

    username: Optional[str] = None
    password: Optional[str] = None  # Can be token or password
    auth_source: str = "none"  # "url_credentials", "platform_integration", or "none"


@dataclass
class ParsedRepoUrl:
    """Parsed repository URL with all components."""

    provider: "GitRepoProvider"
    owner: str
    repo: str
    domain: str
    auth_info: RepoAuthInfo
    base_url: str = (
        ""  # Full base URL with protocol and port (e.g., "http://localhost:6000")
    )
