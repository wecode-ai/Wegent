# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Resolve the calling user's credentials for a Code Wiki repository."""

from typing import Any

from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from app.services.readers.users import userReader
from shared.utils.crypto import decrypt_git_token, is_token_encrypted
from shared.utils.url_util import domains_match


def get_user_git_info(user_id: int, domain: str, db: Session) -> dict[str, Any] | None:
    """Read only the matching token, leaving the ORM user's stored data untouched."""
    user = userReader.get_by_id(db, user_id)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"User with id {user_id} not found",
        )

    for git_info in user.git_info or []:
        if not domains_match(git_info.get("git_domain", ""), domain):
            continue
        token = git_info.get("git_token")
        if token:
            return {
                "type": git_info.get("type"),
                "token": (
                    decrypt_git_token(token) if is_token_encrypted(token) else token
                ),
                "git_domain": git_info.get("git_domain"),
            }
    return None
