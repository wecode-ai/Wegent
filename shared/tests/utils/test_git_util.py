# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

from unittest.mock import patch

import pytest

from shared.utils.git_util import (
    clone_repo_with_token,
    get_safe_git_workspace_key,
    is_gerrit_url,
)


def test_safe_git_workspace_key_uses_domain_and_repository_path():
    key = get_safe_git_workspace_key(
        "https://github.com/wecode-ai/Wegent.git",
        domain="github.com",
        repo="wecode-ai/Wegent",
    )

    assert key == "Wegent"


def test_safe_git_workspace_key_falls_back_to_url_identity():
    key = get_safe_git_workspace_key("git@gitlab.example.com:platform/app.git")

    assert key == "app"


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://github.com/test/repo.git", False),
        ("https://github.company.com/test/repo.git", False),
        ("https://gitlab.com/test/repo.git", False),
        ("https://gitlab.company.com/test/repo.git", False),
        ("https://gitee.com/test/repo.git", False),
        ("https://bitbucket.org/test/repo.git", False),
        ("https://gerrit.example.com/project", True),
        ("http://gerrit.company.com/project", True),
        ("https://code-gerrit.internal.net/repo", True),
        ("https://review.gerrit.company.com/repo", True),
        ("https://git.internal.com/project", False),
        ("https://review.company.com/project", False),
        ("https://code-review.internal.net/repo", False),
        ("git@github.com:test/repo.git", False),
        ("ssh://git@gerrit.example.com:29418/project", True),
    ],
)
def test_is_gerrit_url(url: str, expected: bool) -> None:
    assert is_gerrit_url(url) is expected


@pytest.mark.parametrize(
    ("url", "branch", "username", "token", "expected_credentials"),
    [
        (
            "https://gerrit.example.com/project",
            "main",
            "test_user",
            "test/password/with/slashes",
            "test_user:test%2Fpassword%2Fwith%2Fslashes",
        ),
        (
            "https://github.com/test/repo.git",
            "main",
            "normaluser",
            "ghp_simpletoken123",
            "normaluser:ghp_simpletoken123",
        ),
        (
            "https://gitlab.com/test/repo.git",
            "main",
            "oauth2",
            "glpat-simpletoken",
            "oauth2:glpat-simpletoken",
        ),
        (
            "https://gerrit.example.com/project",
            "main",
            "user@domain.com",
            "token@with@at",
            "user%40domain.com:token%40with%40at",
        ),
        (
            "https://gerrit.example.com/project",
            "main",
            "testuser",
            "token%with%percent",
            "testuser:token%25with%25percent",
        ),
        (
            "https://gerrit.example.com/project",
            "main",
            "testuser",
            "token:with:colon",
            "testuser:token%3Awith%3Acolon",
        ),
        (
            "https://gerrit.example.com/project",
            "main",
            "user@company",
            "abc/def@ghi%jkl:mno+pqr=stu&vwx?yz#123",
            "user%40company:abc%2Fdef%40ghi%25jkl%3Amno%2Bpqr%3Dstu%26vwx%3Fyz%23123",
        ),
        (
            "https://gerrit.example.com/project",
            None,
            "testuser",
            "token/with/slash",
            "testuser:token%2Fwith%2Fslash",
        ),
        (
            "http://gerrit.example.com/project",
            "main",
            "testuser",
            "token@special",
            "testuser:token%40special",
        ),
        (
            "https://gerrit.example.com/project",
            "main",
            "corp/team/user123",
            "http/token/test",
            "corp%2Fteam%2Fuser123:http%2Ftoken%2Ftest",
        ),
    ],
)
def test_clone_repo_with_token(
    url: str, branch: str | None, username: str, token: str, expected_credentials: str
) -> None:
    destination = "/tmp/test-repo"
    with (
        patch("shared.utils.git_util.setup_git_hooks", return_value=(True, None)),
        patch("shared.utils.git_util.subprocess.run") as run,
    ):
        success, error = clone_repo_with_token(
            url, branch, destination, username, token
        )

    assert success is True
    assert error is None
    scheme, repository = url.split("://", 1)
    expected_url = f"{scheme}://{expected_credentials}@{repository}"
    options = ["--branch", branch, "--single-branch"] if branch else []
    run.assert_called_once_with(
        ["git", "clone", *options, expected_url, destination],
        capture_output=True,
        text=True,
        check=True,
    )


def test_clone_repo_with_token_failure() -> None:
    with patch(
        "shared.utils.git_util.subprocess.run", side_effect=Exception("Clone failed")
    ):
        success, error = clone_repo_with_token(
            "https://github.com/test/repo.git",
            "main",
            "/tmp/test-repo",
            "testuser",
            "testtoken",
        )

    assert success is False
    assert "Clone failed" in error
