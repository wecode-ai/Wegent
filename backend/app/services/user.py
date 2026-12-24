# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0


from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from app.models.user import User
from app.services.readers.users import userReader
from shared.utils.crypto import decrypt_git_token, is_token_encrypted


class UserService:
    def get_user_by_id(self, db: Session, user_id: int) -> User:
        """
        Get user object by user ID

        Args:
            db: Database session
            user_id: User ID

        Returns:
            User object

        Raises:
            HTTPException: If user does not exist
        """
        user = userReader.get_by_id(db, user_id)
        if not user:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"User with id {user_id} not found",
            )
        return self.decrypt_user_git_info(user)

    def decrypt_user_git_info(self, user: User) -> User:
        if user is None:
            return user

        # Check if git_info is None or empty
        if user.git_info is None:
            return user

        decrypt_git_info = []

        for git_item in user.git_info:
            plain_token = git_item["git_token"]
            if is_token_encrypted(plain_token):
                git_item["git_token"] = decrypt_git_token(plain_token)

            decrypt_git_info.append(git_item)
        user.git_info = decrypt_git_info
        return user


user_service = UserService()
