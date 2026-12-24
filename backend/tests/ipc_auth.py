# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Model the session service using the caller's database transaction."""


def install_session(monkeypatch):
    from jose import JWTError
    from jose import jwt as jose_jwt

    from app.core.config import settings
    from app.core.session_token import is_user_session_payload
    from app.ipc import auth
    from app.models.user import User

    def session_user(db, token):
        try:
            claims = jose_jwt.decode(
                token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
            )
        except JWTError:
            raise auth.unauthorized() from None
        if not is_user_session_payload(claims) or not claims.get("sub"):
            raise auth.unauthorized()
        return db.query(User).filter(User.user_name == claims["sub"]).first()

    monkeypatch.setattr(auth, "session_user", session_user)


def install(monkeypatch):
    from app.core.config import settings
    from app.ipc import auth

    install_session(monkeypatch)

    def verify(token, endpoint, adapter):
        import jwt

        from app.db.session import SessionLocal

        if endpoint == "/uds/auth/session":
            with SessionLocal() as db:
                user = session_user(db, token)
                if not user or not user.is_active:
                    raise auth.unauthorized()
                return auth.SessionIdentity(user_id=user.id, user_name=user.user_name)
        assert endpoint == "/uds/auth/task"
        try:
            claims = jwt.decode(
                token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
            )
        except jwt.InvalidTokenError:
            raise auth.unauthorized() from None
        if claims.get("type") != "task_token":
            raise auth.unauthorized()
        if any(
            key not in claims
            for key in ("user_id", "user_name", "task_id", "subtask_id")
        ):
            raise auth.unauthorized()
        claims["expire_at"] = claims.get("exp")
        scope = claims.get("project_group_execution")
        if claims.get("device_manager_execution_id") is not None or str(
            claims.get("dispatch_id") or ""
        ).startswith("collaboration-group:"):
            scope = True
        claims["project_group_execution"] = scope if isinstance(scope, bool) else None
        return adapter.validate_python(claims)

    monkeypatch.setattr(auth, "_verify", verify)
