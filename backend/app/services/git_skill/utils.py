# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Repository parsing and Git credentials for Code Wiki."""


import logging
from typing import Any, Dict, Optional
from urllib.parse import urlparse

from fastapi import HTTPException
from sqlalchemy.orm import Session

from app.services.git_skill.models import (
    ParsedRepoUrl,
    RepoAuthInfo,
)
from app.services.git_skill.providers import (
    get_provider_by_host,
)
from shared.utils.crypto import decrypt_git_token
from shared.utils.url_util import domains_match

logger = logging.getLogger(__name__)


def parse_repo_url(url: str) -> ParsedRepoUrl:
    """
    Parse a Git repository URL and return the appropriate provider with auth info.

    Args:
        url: Git repository URL (e.g., "https://github.com/owner/repo")
               or with credentials: "https://user:pass@github.com/owner/repo"

    Returns:
        ParsedRepoUrl with provider, owner, repo, domain, and auth_info

    Raises:
        HTTPException: If URL format is invalid or platform is not supported
    """
    # Normalize URL - add https:// if missing
    if not url.startswith(("http://", "https://")):
        url = f"https://{url}"

    try:
        parsed = urlparse(url)
        # Use hostname instead of netloc to avoid including credentials
        host = parsed.hostname.lower() if parsed.hostname else ""

        # Build base_url with protocol and port
        scheme = parsed.scheme or "https"
        port_str = (
            f":{parsed.port}" if parsed.port and parsed.port not in (80, 443) else ""
        )
        base_url = f"{scheme}://{host}{port_str}"

        # Extract credentials from URL (if present)
        username = parsed.username
        password = parsed.password

        # Determine auth source
        # Support formats:
        # - https://user:pass@host/owner/repo (both username and password)
        # - https://token@host/owner/repo (token as username, no password)
        if username and password:
            auth_source = "url_credentials"
            auth_info = RepoAuthInfo(
                username=username, password=password, auth_source=auth_source
            )
        elif username:
            # Token-only format: https://token@host/owner/repo
            auth_source = "url_credentials"
            auth_info = RepoAuthInfo(
                username="", password=username, auth_source=auth_source
            )
        else:
            auth_source = "none"
            auth_info = RepoAuthInfo(auth_source=auth_source)

        # Remove trailing .git if present
        path = parsed.path.rstrip("/")
        if path.endswith(".git"):
            path = path[:-4]

        # Extract owner and repo from path
        # For GitLab, the path can be nested (e.g., group/subgroup/project)
        # We need to handle this by joining all parts except the last as "owner"
        # and the last part as "repo"
        path_parts = [p for p in path.split("/") if p]
        if len(path_parts) < 2:
            raise HTTPException(
                status_code=400,
                detail="Invalid repository URL format. Expected: https://host/owner/repo",
            )

        # For nested GitLab groups: weibo_rd/common/wecode/wegent-skills
        # owner = "weibo_rd/common/wecode", repo = "wegent-skills"
        repo = path_parts[-1]  # Last part is always the repo name
        owner = "/".join(path_parts[:-1])  # Everything else is the owner/group path

        # Determine provider based on host
        provider = get_provider_by_host(host, base_url)

        return ParsedRepoUrl(
            provider=provider,
            owner=owner,
            repo=repo,
            domain=host,
            auth_info=auth_info,
            base_url=base_url,
        )

    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(
            status_code=400,
            detail=f"Failed to parse repository URL: {str(e)}",
        )


def get_user_git_info(
    user_id: int, domain: str, db: Session
) -> Optional[Dict[str, Any]]:
    """
    Get user's Git info for a specific domain.

    Args:
        user_id: User ID
        domain: Git domain (e.g., "github.com", "gitlab.company.com")
        db: Database session

    Returns:
        Git info dict with decrypted token, or None if not found
    """
    from app.services.user import user_service

    user = user_service.get_user_by_id(db, user_id)
    if not user or not user.git_info:
        return None

    # git_info is a list of GitInfo objects
    for git_info in user.git_info:
        if domains_match(git_info.get("git_domain", ""), domain):
            encrypted_token = git_info.get("git_token")
            if encrypted_token:
                return {
                    "type": git_info.get("type"),
                    "token": decrypt_git_token(encrypted_token),
                    "git_domain": git_info.get("git_domain"),
                }

    return None


MAX_SKILL_SIZE = 10 * 1024 * 1024
