# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
GitHub repository provider implementation
"""

from typing import Any, Dict, List, Optional
from urllib.parse import quote

import requests
from fastapi import HTTPException

from app.core.config import settings
from app.repository.file_status import file_status_letter
from app.repository.interfaces.repository_provider import RepositoryProvider

# GitHub's compare endpoint returns at most this many files and gives no reliable
# signal that it truncated, so hitting it is treated as "the diff is unknown".
GITHUB_COMPARE_FILE_LIMIT = 300


class GitHubProvider(RepositoryProvider):
    """
    GitHub repository provider implementation
    """

    type = "github"
    domain = "github.com"
    api_base_url = "https://api.github.com"
    api_path = "/api/v3"

    def check_user_project_access(
        self,
        token: str,
        git_domain: str,
        repo_name: str,
    ) -> Dict[str, Any]:
        """
        Check if a user has access to a specific GitHub repository.

        Args:
            token: GitHub access token
            git_domain: GitHub domain (e.g., github.com or custom GHE domain)
            repo_name: Repository full name (e.g., "owner/repo")

        Returns:
            Dictionary with access information:
            - has_access: bool - Whether the user has access to the project
            - access_level: int - Access level (mapped from GitHub permission)
            - access_level_name: str - Human readable access level name
            - username: str - Username associated with the token

        Raises:
            HTTPException: When API call fails
        """
        api_base_url = self._get_api_base_url(git_domain)
        decrypt_token = self.decrypt_token(token)

        headers = {
            "Authorization": f"token {decrypt_token}",
            "Accept": "application/vnd.github.v3+json",
        }

        # First get the current user info from the token
        try:
            user_response = requests.get(
                f"{api_base_url}/user",
                headers=headers,
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )
            if user_response.status_code == 401:
                return {
                    "has_access": False,
                    "access_level": 0,
                    "access_level_name": "No Access",
                    "username": "",
                    "error": "Invalid token",
                }
            user_response.raise_for_status()
            user_data = user_response.json()
            username = user_data.get("login", "")
        except requests.exceptions.RequestException as e:
            self.logger.error(f"Failed to get user info: {str(e)}")
            raise HTTPException(status_code=502, detail=f"GitHub API error: {str(e)}")

        # Check repository access by getting user's permission level
        try:
            permission_response = requests.get(
                f"{api_base_url}/repos/{repo_name}/collaborators/{username}/permission",
                headers=headers,
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )

            if permission_response.status_code == 404:
                # User is not a collaborator
                return {
                    "has_access": False,
                    "access_level": 0,
                    "access_level_name": "No Access",
                    "username": username,
                }

            permission_response.raise_for_status()
            permission_data = permission_response.json()
            permission = permission_data.get("permission", "none")

            # Map GitHub permission to access level (similar to GitLab)
            permission_mapping = {
                "admin": (50, "Admin"),
                "maintain": (40, "Maintainer"),
                "push": (30, "Developer"),
                "triage": (20, "Triage"),
                "pull": (10, "Read"),
                "none": (0, "No Access"),
            }

            access_level, access_level_name = permission_mapping.get(
                permission, (0, "Unknown")
            )

            return {
                "has_access": access_level > 0,
                "access_level": access_level,
                "access_level_name": access_level_name,
                "username": username,
            }
        except requests.exceptions.RequestException as e:
            # If we can't check permissions, assume no access
            if hasattr(e, "response") and e.response and e.response.status_code == 403:
                # 403 might mean the token doesn't have permission to check collaborators
                # Try to access the repo directly
                try:
                    repo_response = requests.get(
                        f"{api_base_url}/repos/{repo_name}",
                        headers=headers,
                        timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
                    )
                    if repo_response.status_code == 200:
                        return {
                            "has_access": True,
                            "access_level": 10,
                            "access_level_name": "Read",
                            "username": username,
                        }
                except Exception:
                    pass
                return {
                    "has_access": False,
                    "access_level": 0,
                    "access_level_name": "No Access",
                    "username": username,
                }
            self.logger.error(f"Failed to check repository access: {str(e)}")
            raise HTTPException(status_code=502, detail=f"GitHub API error: {str(e)}")

    # ---- repository state, for deciding whether a code wiki needs regenerating ----

    def get_default_branch_head(
        self, token: str, git_domain: str, repo_name: str
    ) -> Dict[str, str]:
        """Return the default branch and the commit it points at.

        Two targeted calls rather than ``get_branches``, which pages through the
        whole branch list to answer a question about one branch.
        """
        api_base_url = self._get_api_base_url(git_domain)
        headers = {
            "Authorization": f"token {token}",
            "Accept": "application/vnd.github.v3+json",
        }

        repo = requests.get(
            f"{api_base_url}/repos/{repo_name}",
            headers=headers,
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        repo.raise_for_status()
        branch_name = repo.json().get("default_branch") or "main"

        branch = requests.get(
            f"{api_base_url}/repos/{repo_name}/branches/{branch_name}",
            headers=headers,
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        branch.raise_for_status()
        commit = (branch.json() or {}).get("commit") or {}
        return {"branch": branch_name, "commit": commit.get("sha", "")}

    def get_changed_files(
        self, token: str, git_domain: str, repo_name: str, base: str, head: str
    ) -> Optional[List[Dict[str, str]]]:
        """List the files that changed between two commits.

        Returns:
            One entry per file, or ``None`` when the answer would be incomplete.
            GitHub truncates ``compare`` at 300 files, and a partial diff read as a
            complete one would pick an incremental run for a change big enough to
            need a rebuild.
        """
        api_base_url = self._get_api_base_url(git_domain)
        response = requests.get(
            f"{api_base_url}/repos/{repo_name}/compare/{base}...{head}",
            headers={
                "Authorization": f"token {token}",
                "Accept": "application/vnd.github.v3+json",
            },
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        response.raise_for_status()
        payload = response.json() or {}

        files = payload.get("files") or []
        if len(files) >= GITHUB_COMPARE_FILE_LIMIT:
            self.logger.info(
                "Compare of %s is at GitHub's %s file limit; reporting the diff as "
                "unknown rather than truncated",
                repo_name,
                GITHUB_COMPARE_FILE_LIMIT,
            )
            return None

        return [
            {
                "path": entry.get("filename", ""),
                "status": file_status_letter(entry.get("status", "")),
            }
            for entry in files
            if entry.get("filename")
        ]

    def get_tracked_file_count(
        self, token: str, git_domain: str, repo_name: str, ref: str
    ) -> Optional[int]:
        """Count files in a complete Git tree, or return ``None`` when truncated."""
        api_base_url = self._get_api_base_url(git_domain)
        response = requests.get(
            f"{api_base_url}/repos/{repo_name}/git/trees/{quote(ref, safe='')}",
            params={"recursive": "1"},
            headers={
                "Authorization": f"token {token}",
                "Accept": "application/vnd.github.v3+json",
            },
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        response.raise_for_status()
        payload = response.json() or {}
        if payload.get("truncated"):
            self.logger.info(
                "Tree of %s at %s is truncated; repository size is unknown",
                repo_name,
                ref,
            )
            return None
        tree = payload.get("tree")
        if not isinstance(tree, list):
            return None
        return sum(entry.get("type") == "blob" for entry in tree)

    def describe_repository(
        self, token: str, git_domain: str, repo_name: str
    ) -> Optional[Dict[str, Any]]:
        """Metadata a caller needs before binding a repository, or ``None``.

        GitHub answers 404 rather than 403 for a private repository an anonymous
        caller cannot see, which is the behaviour to preserve rather than unpick:
        "not readable" is the whole answer a caller is entitled to.

        Anonymous requests are rate limited to 60 an hour per address, so callers
        are expected to cache this rather than probe per keystroke.
        """
        api_base_url = self._get_api_base_url(git_domain)
        headers = {"Accept": "application/vnd.github.v3+json"}
        if token:
            headers["Authorization"] = f"token {self.decrypt_token(token)}"
        try:
            response = requests.get(
                f"{api_base_url}/repos/{repo_name}",
                headers=headers,
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )
        except requests.exceptions.RequestException as e:
            self._log_domain_failure("describe repository", git_domain, e)
            return None
        if response.status_code != 200:
            return None

        data = response.json() or {}
        return {
            "visibility": data.get("visibility")
            or ("private" if data.get("private") else "public"),
            "default_branch": data.get("default_branch") or "",
            "name": data.get("full_name") or repo_name,
            "description": data.get("description") or "",
        }
