# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""
GitLab repository provider implementation
"""

from typing import Any, Dict, List, Optional
from urllib.parse import quote

import requests
from fastapi import HTTPException

from app.core.config import settings
from app.repository.file_status import FileStatus
from app.repository.interfaces.repository_provider import RepositoryProvider

TRACKED_FILE_COUNT_PAGE_SIZE = 100
MAX_TRACKED_FILE_COUNT_PAGES = 50


class GitLabProvider(RepositoryProvider):
    """
    GitLab repository provider implementation
    """

    type = "gitlab"
    domain = "gitlab.com"
    api_base_url = "https://gitlab.com/api/v4"
    api_path = "/api/v4"

    def _make_request_with_auth_retry(
        self, method: str, url: str, token: str, params: Dict[str, Any] = None, **kwargs
    ) -> requests.Response:
        """
        Make HTTP request with authentication retry logic.
        First tries Bearer token, if 401 then retries with Private-Token.

        Args:
            method: HTTP method (GET, POST, etc.)
            url: Request URL
            token: GitLab token
            params: Query parameters
            **kwargs: Additional arguments for requests

        Returns:
            Response object

        Raises:
            requests.exceptions.RequestException: If both authentication methods fail
        """
        kwargs.setdefault("timeout", settings.REPOSITORY_READ_TIMEOUT_SECONDS)
        # Try Bearer token first (for OAuth tokens)
        headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}

        try:
            response = requests.request(
                method, url, headers=headers, params=params, **kwargs
            )
            if response.status_code != 401:
                response.raise_for_status()
                return response
        except requests.exceptions.RequestException as e:
            if not (
                hasattr(e, "response") and e.response and e.response.status_code == 401
            ):
                raise

        # If 401, retry with Private-Token (for Personal Access Tokens)
        self.logger.info("Bearer auth failed with 401, retrying with Private-Token")
        headers = {"Private-Token": token, "Accept": "application/json"}

        response = requests.request(
            method, url, headers=headers, params=params, **kwargs
        )
        response.raise_for_status()
        return response

    def check_user_project_access(
        self,
        token: str,
        git_domain: str,
        project_id: str,
    ) -> Dict[str, Any]:
        """
        Check if a user has access to a specific GitLab project.

        Args:
            token: GitLab access token
            git_domain: GitLab domain (e.g., gitlab.com or custom domain)
            project_id: Project ID or URL-encoded path (e.g., "namespace/project")

        Returns:
            Dictionary with access information:
            - has_access: bool - Whether the user has access to the project
            - access_level: int - Access level (0=No access, 10=Guest, 20=Reporter, 30=Developer, 40=Maintainer, 50=Owner)
            - access_level_name: str - Human readable access level name
            - username: str - Username associated with the token

        Raises:
            HTTPException: When API call fails
        """
        api_base_url = self._get_api_base_url(git_domain)
        decrypt_token = self.decrypt_token(token)

        # First get the current user info from the token
        try:
            user_response = self._make_request_with_auth_retry(
                method="GET",
                url=f"{api_base_url}/user",
                token=decrypt_token,
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )
            user_data = user_response.json()
            user_id = user_data.get("id")
            username = user_data.get("username", "")
        except requests.exceptions.RequestException as e:
            self.logger.error(f"Failed to get user info: {str(e)}")
            if hasattr(e, "response") and e.response and e.response.status_code == 401:
                return {
                    "has_access": False,
                    "access_level": 0,
                    "access_level_name": "No Access",
                    "username": "",
                    "error": "Invalid token",
                }
            raise HTTPException(status_code=502, detail=f"GitLab API error: {str(e)}")

        # Check project member access
        encoded_project_id = (
            project_id.replace("/", "%2F") if "/" in project_id else project_id
        )
        try:
            # Try to get the project member info for this user
            member_response = self._make_request_with_auth_retry(
                method="GET",
                url=f"{api_base_url}/projects/{encoded_project_id}/members/all/{user_id}",
                token=decrypt_token,
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )
            member_data = member_response.json()
            access_level = member_data.get("access_level", 0)

            access_level_names = {
                10: "Guest",
                20: "Reporter",
                30: "Developer",
                40: "Maintainer",
                50: "Owner",
            }

            return {
                "has_access": True,
                "access_level": access_level,
                "access_level_name": access_level_names.get(access_level, "Unknown"),
                "username": username,
            }
        except requests.exceptions.RequestException as e:
            # 404 means user is not a member of the project
            if hasattr(e, "response") and e.response and e.response.status_code == 404:
                return {
                    "has_access": False,
                    "access_level": 0,
                    "access_level_name": "No Access",
                    "username": username,
                }
            self.logger.error(f"Failed to check project access: {str(e)}")
            raise HTTPException(status_code=502, detail=f"GitLab API error: {str(e)}")

    # ---- repository state, for deciding whether a code wiki needs regenerating ----

    def get_default_branch_head(
        self, token: str, git_domain: str, repo_name: str
    ) -> Dict[str, str]:
        """Return the default branch and the commit it points at."""
        api_base_url = self._get_api_base_url(git_domain)
        encoded = quote(repo_name, safe="")

        project = self._make_request_with_auth_retry(
            method="GET",
            url=f"{api_base_url}/projects/{encoded}",
            token=token,
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        branch_name = (project.json() or {}).get("default_branch") or "main"

        branch = self._make_request_with_auth_retry(
            method="GET",
            url=f"{api_base_url}/projects/{encoded}/repository/branches/"
            f"{quote(branch_name, safe='')}",
            token=token,
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        commit = (branch.json() or {}).get("commit") or {}
        return {"branch": branch_name, "commit": commit.get("id", "")}

    def get_changed_files(
        self, token: str, git_domain: str, repo_name: str, base: str, head: str
    ) -> Optional[List[Dict[str, str]]]:
        """List the files that changed between two commits.

        Returns:
            One entry per file, or ``None`` when GitLab reports that it gave up
            computing the diff. A partial diff read as a complete one would pick an
            incremental run for a change big enough to need a rebuild.
        """
        api_base_url = self._get_api_base_url(git_domain)
        encoded = quote(repo_name, safe="")

        response = self._make_request_with_auth_retry(
            method="GET",
            url=f"{api_base_url}/projects/{encoded}/repository/compare",
            token=token,
            params={"from": base, "to": head},
            timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
        )
        payload = response.json() or {}

        if payload.get("compare_timeout"):
            self.logger.info(
                "GitLab timed out comparing %s; reporting the diff as unknown",
                repo_name,
            )
            return None

        changed: List[Dict[str, str]] = []
        for entry in payload.get("diffs") or []:
            path = entry.get("new_path") or entry.get("old_path") or ""
            if not path:
                continue
            if entry.get("new_file"):
                status = FileStatus.ADDED
            elif entry.get("deleted_file"):
                status = FileStatus.DELETED
            elif entry.get("renamed_file"):
                status = FileStatus.RENAMED
            else:
                status = FileStatus.MODIFIED
            changed.append({"path": path, "status": status.value})
        return changed

    def get_tracked_file_count(
        self, token: str, git_domain: str, repo_name: str, ref: str
    ) -> Optional[int]:
        """Count blobs in GitLab's paginated recursive tree at ``ref``."""
        api_base_url = self._get_api_base_url(git_domain)
        encoded = quote(repo_name, safe="")
        page = "1"
        seen_pages: set[str] = set()
        count = 0
        while page and page not in seen_pages:
            if len(seen_pages) >= MAX_TRACKED_FILE_COUNT_PAGES:
                self.logger.info(
                    "Tree pagination for %s at %s exceeded %s pages; repository size is unknown",
                    repo_name,
                    ref,
                    MAX_TRACKED_FILE_COUNT_PAGES,
                )
                return None
            seen_pages.add(page)
            response = self._make_request_with_auth_retry(
                method="GET",
                url=f"{api_base_url}/projects/{encoded}/repository/tree",
                token=token,
                params={
                    "ref": ref,
                    "recursive": "true",
                    "per_page": str(TRACKED_FILE_COUNT_PAGE_SIZE),
                    "page": page,
                },
                timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
            )
            entries = response.json()
            if not isinstance(entries, list):
                return None
            count += sum(entry.get("type") == "blob" for entry in entries)
            page = str((response.headers or {}).get("X-Next-Page") or "")
        if page:
            self.logger.info(
                "Tree pagination for %s at %s repeated a page; repository size is unknown",
                repo_name,
                ref,
            )
            return None
        return count

    def describe_repository(
        self, token: str, git_domain: str, repo_name: str
    ) -> Optional[Dict[str, Any]]:
        """Metadata a caller needs before binding a repository, or ``None``.

        ``None`` means "not readable with what was supplied" and deliberately does
        not distinguish private from absent: answering that would tell an anonymous
        caller which private repositories exist.

        Works without a token, which is the point — a public repository is readable
        by anyone, and requiring a credential to see that would make a wiki more
        closed than the repository it documents.
        """
        api_base_url = self._get_api_base_url(git_domain)
        url = f"{api_base_url}/projects/{quote(repo_name, safe='')}"
        try:
            if token:
                response = self._make_request_with_auth_retry(
                    method="GET",
                    url=url,
                    token=token,
                    timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
                )
            else:
                response = requests.get(
                    url,
                    headers={"Accept": "application/json"},
                    timeout=settings.REPOSITORY_READ_TIMEOUT_SECONDS,
                )
                if response.status_code != 200:
                    return None
        except requests.exceptions.RequestException as e:
            self._log_domain_failure("describe repository", git_domain, e)
            return None

        data = response.json() or {}
        return {
            "visibility": data.get("visibility") or "private",
            "default_branch": data.get("default_branch") or "",
            "name": data.get("path_with_namespace") or repo_name,
            "description": data.get("description") or "",
        }
