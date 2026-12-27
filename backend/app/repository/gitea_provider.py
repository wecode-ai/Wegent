# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
Gitea repository provider implementation
"""

from typing import Any, Dict, List, Optional
from urllib.parse import quote

import requests
from fastapi import HTTPException

from app.core.config import settings
from app.repository.file_status import file_status_letter
from app.repository.interfaces.repository_provider import RepositoryProvider

# Reading repository state happens on a scheduled path, but an unresponsive instance
# must still fail rather than hold the worker.
REPO_STATE_TIMEOUT_SECONDS = 15
TRACKED_FILE_COUNT_PAGE_SIZE = 100
MAX_TRACKED_FILE_COUNT_PAGES = 50


class GiteaProvider(RepositoryProvider):
    """
    Gitea repository provider implementation
    """

    type = "gitea"
    domain = "gitea.com"
    api_base_url = "https://gitea.com/api/v1"
    api_path = "/api/v1"

    def _build_headers(self, token: str) -> Dict[str, str]:
        return {
            "Authorization": f"token {token}",
            "Accept": "application/json",
        }

    def check_user_project_access(
        self,
        token: str,
        git_domain: str,
        repo_name: str,
    ) -> Dict[str, Any]:
        """
        Check if a user has access to a specific Gitea repository.

        Args:
            token: Gitea access token
            git_domain: Gitea domain
            repo_name: Repository full name (e.g., "owner/repo")

        Returns:
            Dictionary with access information
        """
        api_base_url = self._get_api_base_url(git_domain)
        decrypt_token = self.decrypt_token(token)
        headers = self._build_headers(decrypt_token)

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
            username = user_data.get("login", "") or user_data.get("username", "")
        except requests.exceptions.RequestException as e:
            self.logger.error(f"Failed to get user info from Gitea: {str(e)}")
            raise HTTPException(status_code=502, detail=f"Gitea API error: {str(e)}")

        try:
            repo_response = requests.get(
                f"{api_base_url}/repos/{repo_name}",
                headers=headers,
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )
            if repo_response.status_code == 404:
                return {
                    "has_access": False,
                    "access_level": 0,
                    "access_level_name": "No Access",
                    "username": username,
                }

            repo_response.raise_for_status()
            repo_data = repo_response.json()
            permissions = repo_data.get("permissions", {})

            permission_mapping = {
                "admin": (50, "Admin"),
                "write": (30, "Developer"),
                "push": (30, "Developer"),
                "read": (10, "Read"),
                "pull": (10, "Read"),
            }

            access_level = 0
            access_level_name = "No Access"

            if permissions.get("admin"):
                access_level, access_level_name = permission_mapping["admin"]
            elif permissions.get("push") or permissions.get("write"):
                access_level, access_level_name = permission_mapping["push"]
            elif permissions.get("pull") or permissions.get("read"):
                access_level, access_level_name = permission_mapping["pull"]

            return {
                "has_access": access_level > 0,
                "access_level": access_level,
                "access_level_name": access_level_name,
                "username": username,
            }
        except requests.exceptions.RequestException as e:
            self.logger.error(f"Failed to check Gitea repository access: {str(e)}")
            raise HTTPException(status_code=502, detail=f"Gitea API error: {str(e)}")

    # ---- repository state, for deciding whether a code wiki needs regenerating ----

    def get_default_branch_head(
        self, token: str, git_domain: str, repo_name: str
    ) -> Dict[str, str]:
        """Return the default branch and the commit it points at."""
        api_base_url = self._get_api_base_url(git_domain)
        headers = self._build_headers(token)

        repo = requests.get(
            f"{api_base_url}/repos/{repo_name}",
            headers=headers,
            timeout=REPO_STATE_TIMEOUT_SECONDS,
        )
        repo.raise_for_status()
        branch_name = (repo.json() or {}).get("default_branch") or "main"

        branch = requests.get(
            f"{api_base_url}/repos/{repo_name}/branches/{branch_name}",
            headers=headers,
            timeout=REPO_STATE_TIMEOUT_SECONDS,
        )
        branch.raise_for_status()
        commit = (branch.json() or {}).get("commit") or {}
        return {"branch": branch_name, "commit": commit.get("id", "")}

    def get_changed_files(
        self, token: str, git_domain: str, repo_name: str, base: str, head: str
    ) -> Optional[List[Dict[str, str]]]:
        """List the files that changed between two commits.

        Returns:
            One entry per file, or ``None`` when this Gitea cannot answer. The
            compare endpoint arrived in Gitea 1.17 and self-hosted instances lag, so
            an older one reports the diff as unknown and gets a full rebuild rather
            than an error.
        """
        api_base_url = self._get_api_base_url(git_domain)
        response = requests.get(
            f"{api_base_url}/repos/{repo_name}/compare/{base}...{head}",
            headers=self._build_headers(token),
            timeout=REPO_STATE_TIMEOUT_SECONDS,
        )
        if response.status_code == 404:
            self.logger.info(
                "Gitea at %s has no compare endpoint; reporting the diff as unknown",
                git_domain,
            )
            return None
        response.raise_for_status()

        payload = response.json() or {}
        return [
            {
                "path": entry.get("filename", ""),
                "status": file_status_letter(entry.get("status", "")),
            }
            for entry in (payload.get("files") or [])
            if entry.get("filename")
        ]

    def get_tracked_file_count(
        self, token: str, git_domain: str, repo_name: str, ref: str
    ) -> Optional[int]:
        """Count blobs in Gitea's paginated recursive tree at ``ref``."""
        api_base_url = self._get_api_base_url(git_domain)
        count = 0
        for page in range(1, MAX_TRACKED_FILE_COUNT_PAGES + 1):
            response = requests.get(
                f"{api_base_url}/repos/{repo_name}/git/trees/{quote(ref, safe='')}",
                params={
                    "recursive": "true",
                    "page": page,
                    "per_page": TRACKED_FILE_COUNT_PAGE_SIZE,
                },
                headers=self._build_headers(token),
                timeout=REPO_STATE_TIMEOUT_SECONDS,
            )
            response.raise_for_status()
            payload = response.json() or {}
            tree = payload.get("tree")
            if not isinstance(tree, list):
                return None
            count += sum(entry.get("type") == "blob" for entry in tree)
            if not payload.get("truncated"):
                return count

        self.logger.info(
            "Tree pagination for %s at %s exceeded %s pages; repository size is unknown",
            repo_name,
            ref,
            MAX_TRACKED_FILE_COUNT_PAGES,
        )
        return None

    def describe_repository(
        self, token: str, git_domain: str, repo_name: str
    ) -> Optional[Dict[str, Any]]:
        """Metadata a caller needs before binding a repository, or ``None``.

        ``None`` means "not readable with what was supplied"; private and absent are
        deliberately not told apart.
        """
        api_base_url = self._get_api_base_url(git_domain)
        headers = {"Accept": "application/json"}
        if token:
            headers["Authorization"] = f"token {self.decrypt_token(token)}"
        try:
            response = requests.get(
                f"{api_base_url}/repos/{repo_name}",
                headers=headers,
                timeout=REPO_STATE_TIMEOUT_SECONDS,
            )
        except requests.exceptions.RequestException as e:
            self._log_domain_failure("describe repository", git_domain, e)
            return None
        if response.status_code != 200:
            return None

        data = response.json() or {}
        return {
            "visibility": "private" if data.get("private") else "public",
            "default_branch": data.get("default_branch") or "",
            "name": data.get("full_name") or repo_name,
            "description": data.get("description") or "",
        }
