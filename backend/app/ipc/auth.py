# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Session and task credential verification over the private socket."""

from typing import Protocol

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, StrictInt, TypeAdapter, ValidationError
from sqlalchemy.orm import Session

from app.ipc.client import socket_path
from app.models.user import User
from app.schemas.task_token import TaskTokenInfo

_INVALID = "Could not validate credentials"


class SessionIdentity(BaseModel):
    user_id: StrictInt
    user_name: str


def unauthorized(detail: str = _INVALID) -> HTTPException:
    return HTTPException(
        status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"}
    )


def session_user(db: Session, token: str) -> User | None:
    return db.get(User, session_identity(token).user_id)


def session_identity(token: str) -> SessionIdentity:
    return _verify(token, "/uds/auth/session", _SESSION)


_SESSION = TypeAdapter(SessionIdentity)
_TASK = TypeAdapter(TaskTokenInfo)


def verify_task_token(token: str) -> TaskTokenInfo | None:
    try:
        return _verify(token, "/uds/auth/task", _TASK)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        return None


def _verify(token: str, endpoint: str, adapter: TypeAdapter):
    # Keep malformed header values out of HTTP transport and exception logs.
    if not token or not token.isascii() or not token.isprintable() or " " in token:
        raise unauthorized()
    try:
        transport = httpx.HTTPTransport(uds=socket_path(), trust_env=False)
        with httpx.Client(transport=transport, trust_env=False, timeout=5) as client:
            response = client.post(
                f"http://localhost{endpoint}",
                headers={"Authorization": f"Bearer {token}"},
            )
        if response.status_code == 401:
            try:
                detail = response.json().get("detail")
            except (ValueError, AttributeError):
                detail = None
            if detail in ("Not authenticated", "User not activated"):
                raise unauthorized(detail)
            raise unauthorized()
        if response.status_code == 403:
            raise HTTPException(status_code=403, detail="Forbidden")
        response.raise_for_status()
        return adapter.validate_json(response.content, strict=True)
    except (httpx.HTTPError, ValidationError):
        raise HTTPException(
            status_code=503, detail="Session service unavailable"
        ) from None


def optional_session_user(db: Session, token: str) -> User | None:
    """Only a rejected session permits testing another credential type."""
    try:
        return session_user(db, token)
    except HTTPException as exc:
        if exc.status_code != 401:
            raise
        return None


class _ScopedTask(Protocol):
    @property
    def project_group_execution(self) -> bool | None: ...

    @property
    def task_id(self) -> int | None: ...

    @property
    def user_id(self) -> int: ...


def is_project_group_task(db: Session, token: _ScopedTask) -> bool:
    """Recognize current signatures and the persisted scope of legacy managed Tasks."""
    if token.project_group_execution is not None:
        return token.project_group_execution
    if not token.task_id or token.task_id <= 0:
        return False
    from app.ipc.tasks import snapshot

    document = snapshot(token.task_id, "owned", user_id=token.user_id)
    if not isinstance(document, dict):
        return False
    metadata = document.get("metadata")
    labels = metadata.get("labels") if isinstance(metadata, dict) else None
    if not isinstance(labels, dict):
        return False
    return (
        labels.get("source") == "project_automation"
        and labels.get(
            "projectGroupExecution",
            labels.get("dispatchRole") == "executor"
            or labels.get("projectAutomationManagerSubtaskId") is not None,
        )
        is True
    )
