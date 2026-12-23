# SPDX-FileCopyrightText: 2025 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

import hashlib
import json
import logging
import re
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, Any, Dict, Optional, Union

from fastapi import Depends, Header, HTTPException, Request, Security, status
from fastapi.security import APIKeyHeader, OAuth2PasswordBearer
from fastapi.security.utils import get_authorization_scheme_param
from jose import JWTError, jwt
from passlib.context import CryptContext
from sqlalchemy import select
from sqlalchemy.orm import Session

from app.api.dependencies import get_db
from app.core.config import settings
from app.core.session_token import MODEL_INFERENCE_SCOPE, is_user_session_payload
from app.ipc import auth as session_auth
from app.models.api_key import KEY_TYPE_PERSONAL, KEY_TYPE_SERVICE, APIKey
from app.models.user import User
from app.schemas.user import TokenData
from app.services.k_batch import apply_default_resources_sync
from app.services.readers.users import userReader

# Lazy imports for telemetry - only import SpanAttributes which is a pure Python class
from shared.telemetry.context.attributes import SpanAttributes
from shared.telemetry.core import is_telemetry_enabled

# Type hints only
if TYPE_CHECKING:
    from opentelemetry.trace import Tracer

logger = logging.getLogger(__name__)

# Lazy tracer - will be initialized on first use when telemetry is enabled
_tracer: Optional["Tracer"] = None


def _get_tracer() -> "Tracer":
    """Get or create the tracer instance lazily."""
    global _tracer
    if _tracer is None:
        from opentelemetry import trace

        _tracer = trace.get_tracer(__name__)
    return _tracer


def _set_user_context(user_id: str, user_name: str) -> None:
    """Set user context in ContextVars and current span when telemetry is enabled."""
    from shared.telemetry.context.span import set_user_context

    set_user_context(user_id=user_id, user_name=user_name)


# Password hashing context
pwd_context = CryptContext(schemes=["bcrypt"], deprecated="auto")

# OAuth2 password mode
oauth2_scheme = OAuth2PasswordBearer(tokenUrl=f"{settings.API_PREFIX}/auth/oauth2")
# OAuth2 scheme that allows optional authentication (returns None instead of raising)
oauth2_scheme_optional = OAuth2PasswordBearer(
    tokenUrl=f"{settings.API_PREFIX}/auth/oauth2", auto_error=False
)
api_key_header_optional = APIKeyHeader(name="X-API-Key", auto_error=False)


def extract_authorization_token(authorization: Optional[str]) -> str:
    """Extract a case-insensitive Bearer credential or return a plain token."""
    scheme, token = get_authorization_scheme_param(authorization)
    if scheme.lower() == "bearer":
        return token
    return authorization or ""


def get_current_user(
    token: str = Depends(oauth2_scheme), db: Session = Depends(get_db)
) -> User:
    with _get_tracer().start_as_current_span("auth.get_current_user") as span:
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt")
            span.set_attribute(SpanAttributes.AUTH_TOKEN_TYPE, "bearer")
            span.set_attribute(SpanAttributes.AUTH_SOURCE, "authorization_header")
        try:
            user = session_auth.session_user(db, token)
            if user is None:
                raise session_auth.unauthorized()
            if not user.is_active:
                raise session_auth.unauthorized("User not activated")
        except HTTPException as exc:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, exc.detail)
            raise
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
            span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
            span.set_attribute(SpanAttributes.USER_ID, str(user.id))
            _set_user_context(user_id=str(user.id), user_name=user.user_name)
        return user


@dataclass(frozen=True)
class RuntimeAccount:
    user: User
    via_device_key: bool
    via_control_task: bool = False


def get_runtime_account(
    token: str = Depends(oauth2_scheme), db: Session = Depends(get_db)
) -> RuntimeAccount:
    """Accept a user session or active personal device key for runtime endpoints."""
    from app.core.auth_utils import is_api_key, verify_api_key

    if not is_api_key(token):
        return RuntimeAccount(get_current_user(token, db), via_device_key=False)
    user = verify_api_key(db, token, update_last_used_at=False)
    if user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired API key",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return RuntimeAccount(user, via_device_key=True)


def get_runtime_control_account(
    account: RuntimeAccount = Depends(get_runtime_account),
    execution_token: str | None = Header(
        default=None, alias="X-Wework-Control-Task", include_in_schema=False
    ),
) -> RuntimeAccount:
    """Recognize a personal turn acting through its own device connection."""
    if not account.via_device_key or execution_token is None:
        return account
    from app.services.auth.task_token import verify_task_token

    identity = verify_task_token(execution_token)
    if (
        identity is None
        or identity.user_id != account.user.id
        or not identity.personal_runtime_control
        or (identity.task_id, identity.subtask_id) != (0, 0)
        or not identity.expire_at
        or identity.project_group_execution
        or identity.dispatch_id is not None
        or identity.dispatch_role is not None
        or identity.manager_agent_id is not None
    ):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="A personal execution for the connected account is required",
        )
    return RuntimeAccount(account.user, via_device_key=True, via_control_task=True)


def get_runtime_control_user(
    account: RuntimeAccount = Depends(get_runtime_control_account),
) -> User:
    if account.via_device_key and not account.via_control_task:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="A personal execution for the connected account is required",
        )
    return account.user


def get_model_inference_user(
    token: str = Depends(oauth2_scheme), db: Session = Depends(get_db)
) -> tuple[User, int | None]:
    from app.core.auth_utils import is_api_key

    if is_api_key(token):
        return get_runtime_account(token, db).user, None
    return _authenticated_user(token, db, allow_inference=True)


def _authenticated_user(
    token: str, db: Session, *, allow_inference: bool
) -> tuple[User, int | None]:
    with _get_tracer().start_as_current_span("auth.get_current_user") as span:
        # Set auth method attributes
        if is_telemetry_enabled():

            span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt")
            span.set_attribute(SpanAttributes.AUTH_TOKEN_TYPE, "bearer")
            span.set_attribute(SpanAttributes.AUTH_SOURCE, "authorization_header")

        try:
            # Verify token
            token_data = verify_token(token, allow_inference=allow_inference)
            username = token_data.get("username")

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.USER_NAME, username)

            # Query user
            # Authentication only needs the user record. Decrypting optional Git
            # credentials here makes every protected endpoint depend on Git crypto
            # configuration and can reject an otherwise valid login.
            user = db.query(User).filter(User.user_name == username).first()
            if user is None:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "user_not_found"
                    )
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Could not validate credentials",
                    headers={"WWW-Authenticate": "Bearer"},
                )
            if not user.is_active:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "user_inactive"
                    )
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="User not activated",
                    headers={"WWW-Authenticate": "Bearer"},
                )

            # Set user context for tracing
            if is_telemetry_enabled():

                span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                _set_user_context(user_id=str(user.id), user_name=user.user_name)

            return user, token_data.get("model_kind_id")
        except HTTPException:
            raise
        except Exception as e:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, str(e)[:200])
                span.record_exception(e)
            raise


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """
    Verify password

    Args:
        plain_password: Plain text password
        hashed_password: Hashed password

    Returns:
        Whether the password matches
    """
    return pwd_context.verify(plain_password, hashed_password)


def get_password_hash(password: str) -> str:
    """
    Generate password hash

    Args:
        password: Plain text password

    Returns:
        Password hash
    """
    return pwd_context.hash(password)


def create_access_token(
    data: Dict[str, Any], expires_delta: Optional[int] = None
) -> str:
    """
    Create access token

    Args:
        data: Token data
        expires_delta: Expiration time (minutes)

    Returns:
        Access token
    """
    from datetime import timezone

    to_encode = data.copy()
    if expires_delta:
        expire = datetime.now(timezone.utc) + timedelta(minutes=expires_delta)
    else:
        expire = datetime.now(timezone.utc) + timedelta(
            minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES
        )
    to_encode.update({"exp": expire})
    encoded_jwt = jwt.encode(
        to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM
    )
    return encoded_jwt


def authenticate_user(
    db: Session, username: str, password: Optional[str] = None, **kwargs
) -> Union[User, None]:
    """
    Authenticate user with username and password

    Args:
        db: Database session
        username: Username
        password: Password
        **kwargs: Other authentication parameters

    Returns:
        User object if authentication is successful, None otherwise
    """
    with _get_tracer().start_as_current_span("auth.authenticate_user") as span:
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_METHOD, "password")
            span.set_attribute(SpanAttributes.AUTH_SOURCE, "login_form")
            if username:
                span.set_attribute(SpanAttributes.USER_NAME, username)

        if not username or not password:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON,
                    "missing_credentials",
                )
            return None

        user = db.scalar(select(User).where(User.user_name == username))
        if not user:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, "user_not_found")
            return None

        if not user.is_active:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, "user_inactive")
            raise HTTPException(status_code=400, detail="User not activated")

        if not verify_password(password, user.password_hash):
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "invalid_password"
                )
            return None

        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
            span.set_attribute(SpanAttributes.USER_ID, str(user.id))
            _set_user_context(user_id=str(user.id), user_name=user.user_name)

        return user


def verify_token(token: str, *, allow_inference: bool = False) -> Dict[str, Any]:
    """
    Verify token

    Args:
        token: Authentication token

    Returns:
        Data contained in the token

    Raises:
        HTTPException: Exception thrown when token is invalid
    """
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )

    try:
        payload = jwt.decode(
            token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
        )
        inference = (
            allow_inference
            and payload.get("scope") == MODEL_INFERENCE_SCOPE
            and payload.get("token_use") is None
        )
        if not inference and not is_user_session_payload(payload):
            raise credentials_exception
        username: str = payload.get("sub")
        if username is None:
            raise credentials_exception
        token_data = TokenData(username=username)
        verified = {"username": token_data.username}
        if inference:
            binding = payload.get("model_kind_id")
            if type(binding) is not int or binding <= 0:
                raise credentials_exception
            verified["model_kind_id"] = binding
        return verified
    except JWTError:
        raise credentials_exception


def get_username_from_request(request) -> str:
    """
    Extract username from Authorization header in request

    Args:
        request: FastAPI Request object

    Returns:
        Username or 'anonymous'/'internal-service' if not found/invalid
    """
    # Check for internal service requests first
    service_name = request.headers.get("X-Service-Name")
    if service_name:
        return f"[{service_name}]"

    auth_header = request.headers.get("Authorization")
    if not auth_header or not auth_header.startswith("Bearer "):
        return "anonymous"

    try:
        token = auth_header.split(" ")[1]
        token_data = verify_token(token)
        return token_data.get("username", "anonymous")
    except Exception:
        return "anonymous"


def get_admin_user(current_user: User = Depends(get_current_user)) -> User:
    """
    Verify if current user is admin user

    Args:
        current_user: Currently logged in user

    Returns:
        Current user object

    Raises:
        HTTPException: If user is not admin
    """
    with _get_tracer().start_as_current_span("auth.get_admin_user") as span:
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.USER_ID, str(current_user.id))
            span.set_attribute(SpanAttributes.USER_NAME, current_user.user_name)
            span.set_attribute("auth.role_check", "admin")

        # Check user's role field to determine admin status
        if current_user.role != "admin":
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "insufficient_permissions"
                )
                span.set_attribute("auth.user_role", current_user.role or "user")
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Permission denied. Admin access required.",
            )

        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
            span.set_attribute("auth.user_role", "admin")

        return current_user


def get_current_user_from_token(token: str, db: Session) -> Optional[User]:
    if not token:
        return None
    user = session_auth.optional_session_user(db, token)
    if user is None or not user.is_active:
        return None
    if is_telemetry_enabled():
        _set_user_context(user_id=str(user.id), user_name=user.user_name)
    return user


def _legacy_get_current_user_from_token(token: str, db: Session) -> Optional[User]:
    """
    Get current user from a JWT token, returning ``None`` only when it is invalid.

    This function is useful for optional authentication scenarios. Database and
    other unexpected failures propagate so callers do not mistake a server failure
    for an invalid credential.

    Args:
        token: JWT token string
        db: Database session

    Returns:
        User object if token is valid and user exists, None otherwise
    """
    with _get_tracer().start_as_current_span(
        "auth.get_current_user_from_token"
    ) as span:
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt")
            span.set_attribute(SpanAttributes.AUTH_TOKEN_TYPE, "bearer")

        try:
            payload = jwt.decode(
                token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM]
            )
            if not is_user_session_payload(payload):
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON,
                        "non_session_token_rejected",
                    )
                return None
            username: str = payload.get("sub")
            if username is None:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "missing_username_in_token"
                    )
                return None

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.USER_NAME, username)

            # Optional authentication has the same boundary as required
            # authentication: loading a session user must not decrypt optional
            # Git credentials.
            user = db.query(User).filter(User.user_name == username).first()
            if user:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
            else:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "user_not_found"
                    )
            return user
        except JWTError as e:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, f"jwt_error:{str(e)[:100]}"
                )
            return None
        except Exception as e:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, f"error:{str(e)[:100]}"
                )
            raise


def get_api_key_from_header(
    authorization: str = Header(default=""),
    x_api_key: str = Header(default="", alias="X-API-Key"),
    wegent_source: str = Header(default="", alias="wegent-source"),
) -> str:
    """
    Extract API key from Authorization header, X-API-Key header, or wegent-source header.

    Args:
        authorization: Authorization header value
        x_api_key: X-API-Key header value
        wegent_source: wegent-source header value (service key)

    Returns:
        API key string or empty string if not found
    """
    # Priority: X-API-Key > Authorization Bearer > wegent-source
    if x_api_key and x_api_key.startswith("wg-"):
        return x_api_key
    if authorization and authorization.strip():
        # Case-insensitive, whitespace-tolerant Bearer parsing (RFC 7235)
        parts = authorization.split(maxsplit=1)
        if parts[0].lower() == "bearer" and len(parts) == 2:
            token = parts[1].strip()
            if token.startswith("wg-"):
                return token
    if wegent_source and wegent_source.startswith("wg-"):
        return wegent_source
    return ""


@dataclass
class AuthContext:
    """Authentication context containing user and optional service key info."""

    user: User
    api_key_name: Optional[str] = None  # API key name used for authentication


def get_auth_context(
    db: Session = Depends(get_db),
    api_key: str = Depends(get_api_key_from_header),
    wegent_username: Optional[str] = Header(default=None, alias="wegent-username"),
    authorization: str = Header(default=""),
) -> AuthContext:
    """
    Flexible authentication: supports personal API key, service key, and JWT Bearer token.

    Authentication logic:
    - Personal API key: returns the key owner directly, ignores wegent-username
    - Service API key: requires username via wegent-username header OR api_key#username format
    - JWT Bearer token: fallback when no API key is present; extracts user from JWT claims

    Args:
        db: Database session
        api_key: API key string (from X-API-Key, Authorization, or wegent-source header)
                 For service keys, supports "api_key#username" format
        wegent_username: Username to impersonate (from wegent-username header, required for service keys)
        authorization: Raw Authorization header for JWT Bearer token fallback

    Returns:
        AuthContext containing authenticated User and optional api_key_name

    Raises:
        HTTPException: If no authentication method succeeds
    """
    with _get_tracer().start_as_current_span("auth.get_auth_context") as span:
        # Set initial auth attributes
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key")
            span.set_attribute(SpanAttributes.AUTH_TOKEN_TYPE, "api_key")

        if not api_key:
            # Fallback: try JWT Bearer token from Authorization header
            # (e.g. task tokens, session tokens)
            if authorization and authorization.strip():
                # Split on whitespace, compare scheme case-insensitively (RFC 7235)
                parts = authorization.split(maxsplit=1)
                if parts[0].lower() == "bearer" and len(parts) == 2:
                    token = parts[1].strip()
                    # Skip wg- prefixed tokens: already handled by get_api_key_from_header
                    if not token.startswith("wg-"):

                        user = session_auth.optional_session_user(db, token)
                        if user and user.is_active:
                            if is_telemetry_enabled():
                                span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt")
                                span.set_attribute(
                                    SpanAttributes.AUTH_TOKEN_TYPE, "bearer"
                                )
                                span.set_attribute(
                                    SpanAttributes.AUTH_SOURCE,
                                    "authorization_header",
                                )
                                span.set_attribute(
                                    SpanAttributes.AUTH_RESULT, "success"
                                )
                                span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                                span.set_attribute(
                                    SpanAttributes.USER_NAME, user.user_name
                                )
                                _set_user_context(
                                    user_id=str(user.id),
                                    user_name=user.user_name,
                                )
                            return AuthContext(user=user, api_key_name=None)

                        # Try task token as fallback
                        token_info = session_auth.verify_task_token(token)
                        if token_info:
                            user = (
                                db.query(User)
                                .filter(User.id == token_info.user_id)
                                .first()
                            )
                            if user and user.is_active:
                                if is_telemetry_enabled():
                                    span.set_attribute(
                                        SpanAttributes.AUTH_METHOD, "task_token"
                                    )
                                    span.set_attribute(
                                        SpanAttributes.AUTH_TOKEN_TYPE, "bearer"
                                    )
                                    span.set_attribute(
                                        SpanAttributes.AUTH_SOURCE,
                                        "authorization_header",
                                    )
                                    span.set_attribute(
                                        SpanAttributes.AUTH_RESULT, "success"
                                    )
                                    span.set_attribute(
                                        SpanAttributes.USER_ID, str(user.id)
                                    )
                                    span.set_attribute(
                                        SpanAttributes.USER_NAME, user.user_name
                                    )
                                    _set_user_context(
                                        user_id=str(user.id),
                                        user_name=user.user_name,
                                    )
                                return AuthContext(user=user, api_key_name=None)

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "api_key_missing"
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="API key is required",
                headers={"WWW-Authenticate": "Bearer"},
            )

        # Parse api_key#username format
        actual_api_key = api_key
        username_from_key = None
        if "#" in api_key:
            parts = api_key.split("#", 1)
            actual_api_key = parts[0]
            username_from_key = parts[1] if len(parts) > 1 and parts[1] else None
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_SOURCE, "api_key_with_username")
        else:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_SOURCE, "api_key_header")

        key_hash = hashlib.sha256(actual_api_key.encode()).hexdigest()
        api_key_record = (
            db.query(APIKey)
            .filter(
                APIKey.key_hash == key_hash,
                APIKey.is_active == True,
            )
            .first()
        )

        if not api_key_record:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "api_key_invalid"
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid API key",
            )

        # Set API key info in span
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_API_KEY_NAME, api_key_record.name)
            span.set_attribute(
                SpanAttributes.AUTH_API_KEY_TYPE, api_key_record.key_type
            )

        # Check expiration
        if api_key_record.expires_at < datetime.utcnow():
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "api_key_expired"
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="API key has expired",
            )

        # Update last_used_at
        api_key_record.last_used_at = datetime.utcnow()
        db.commit()

        # Personal key: return the key owner directly
        if api_key_record.key_type == KEY_TYPE_PERSONAL:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key_personal")

            user = userReader.get_by_id(db, api_key_record.user_id)
            if user and user.is_active:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
                return AuthContext(user=user, api_key_name=api_key_record.name)

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON,
                    "user_not_found" if not user else "user_inactive",
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="User not found or inactive",
            )

        # Service key: require username via header or api_key#username format
        if api_key_record.key_type == KEY_TYPE_SERVICE:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key_service")

            # Priority: username_from_key (api_key#username) > wegent_username header
            target_username = username_from_key or wegent_username
            if not target_username:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON,
                        "username_required_for_service_key",
                    )
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Username is required for service key authentication (use wegent-username header)",
                )

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.USER_NAME, target_username)

            # Validate username format: only letters, numbers, underscores, hyphens
            if not re.match(r"^[a-zA-Z0-9_-]+$", target_username):
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "invalid_username_format"
                    )
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Username can only contain letters, numbers, underscores, and hyphens",
                )

            # Try to find existing user
            user = userReader.get_by_name(db, target_username)

            if user:
                if not user.is_active:
                    if is_telemetry_enabled():
                        span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                        span.set_attribute(
                            SpanAttributes.AUTH_FAILURE_REASON, "user_inactive"
                        )
                    raise HTTPException(
                        status_code=status.HTTP_401_UNAUTHORIZED,
                        detail=f"User '{target_username}' is inactive",
                    )
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    span.set_attribute(SpanAttributes.AUTH_USER_CREATED, False)
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
                return AuthContext(user=user, api_key_name=api_key_record.name)

            # User not found, auto-create for service key authentication
            logger.info(
                f"Auto-creating user '{target_username}' via service key '{api_key_record.name}'"
            )

            if is_telemetry_enabled():
                span.add_event(
                    "user_auto_created",
                    {
                        "username": target_username,
                        "service_key": api_key_record.name,
                    },
                )

            # Create new user with minimal info
            # auth_source uses "api:{service_key_name}" to track which service key created this user
            new_user = User(
                user_name=target_username,
                email=f"{target_username}@api.auto",  # Placeholder email
                password_hash=get_password_hash(
                    str(uuid.uuid4())
                ),  # Random password for security
                git_info=[],
                is_active=True,
                preferences=json.dumps({}),
                auth_source=f"api:{api_key_record.name}",  # Track which service key created this user
            )
            db.add(new_user)
            db.commit()
            db.refresh(new_user)

            # Apply default resources synchronously for new API-created users
            try:
                apply_default_resources_sync(new_user.id)
                # Commit transaction after applying default resources to ensure
                # initialized resources are visible to subsequent queries
                db.commit()
            except Exception as e:
                logger.warning(
                    f"Failed to apply default resources for user {new_user.id}: {e}"
                )

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                span.set_attribute(SpanAttributes.USER_ID, str(new_user.id))
                span.set_attribute(SpanAttributes.AUTH_USER_CREATED, True)
                _set_user_context(
                    user_id=str(new_user.id), user_name=new_user.user_name
                )

            return AuthContext(user=new_user, api_key_name=api_key_record.name)

        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
            span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, "unknown_key_type")
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid authentication credentials",
        )


def get_current_user_flexible(
    auth_context: AuthContext = Depends(get_auth_context),
) -> User:
    """
    Get current user from auth context (for backward compatibility).

    Args:
        auth_context: Authentication context

    Returns:
        Authenticated User object
    """
    return auth_context.user


def get_current_user_flexible_for_executor(
    db: Session = Depends(get_db),
    oauth2_token: Optional[str] = Security(oauth2_scheme_optional),
    x_api_key_security: Optional[str] = Security(api_key_header_optional),
    authorization: str = Header(default="", include_in_schema=False),
    x_api_key: str = Header(
        default="",
        alias="X-API-Key",
        include_in_schema=False,
    ),
) -> User:
    """
    Flexible authentication supporting both JWT Token and API Key.

    This dependency is designed for Executor-related endpoints that need to
    support both authentication methods. Only personal API keys are supported.

    Priority:
    1. X-API-Key header (if starts with 'wg-')
    2. Authorization: Bearer header

    Args:
        db: Database session
        oauth2_token: Bearer credential parsed by FastAPI
        x_api_key_security: API key parsed by FastAPI
        authorization: Authorization header value (Bearer token)
        x_api_key: X-API-Key header value

    Returns:
        Authenticated User object

    Raises:
        HTTPException: 401 if authentication fails
    """
    from app.core.auth_utils import is_api_key, verify_api_key

    with _get_tracer().start_as_current_span(
        "auth.get_current_user_flexible_for_executor"
    ) as span:
        resolved_x_api_key = x_api_key_security or x_api_key

        # Priority 1: X-API-Key header
        if resolved_x_api_key and is_api_key(resolved_x_api_key):
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key")
                span.set_attribute(SpanAttributes.AUTH_SOURCE, "x_api_key_header")

            user = verify_api_key(db, resolved_x_api_key)
            if user:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
                return user

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "invalid_api_key"
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or expired API key",
                headers={"WWW-Authenticate": "Bearer"},
            )

        # Priority 2: Authorization Bearer header
        token = oauth2_token or extract_authorization_token(authorization)
        if token:
            # Check if it's an API Key in Bearer header
            if is_api_key(token):
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key")
                    span.set_attribute(
                        SpanAttributes.AUTH_SOURCE, "authorization_header"
                    )

                user = verify_api_key(db, token)
                if user:
                    if is_telemetry_enabled():
                        span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                        span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                        span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                        _set_user_context(
                            user_id=str(user.id), user_name=user.user_name
                        )
                    return user

                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "invalid_api_key"
                    )
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Invalid or expired API key",
                    headers={"WWW-Authenticate": "Bearer"},
                )

            # It's a JWT token
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt")
                span.set_attribute(SpanAttributes.AUTH_SOURCE, "authorization_header")

            user = session_auth.optional_session_user(db, token)
            if user:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
                return user

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, "invalid_jwt")
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Could not validate credentials",
                headers={"WWW-Authenticate": "Bearer"},
            )

        # No authentication provided
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
            span.set_attribute(
                SpanAttributes.AUTH_FAILURE_REASON, "missing_credentials"
            )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing authentication credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )


def get_current_user_jwt_apikey_tasktoken(
    request: Request,
    db: Session = Depends(get_db),
    oauth2_token: Optional[str] = Security(oauth2_scheme_optional),
    x_api_key_security: Optional[str] = Security(api_key_header_optional),
    authorization: str = Header(default="", include_in_schema=False),
    x_api_key: str = Header(
        default="",
        alias="X-API-Key",
        include_in_schema=False,
    ),
) -> User:
    """
    Flexible authentication supporting JWT Token, API Key, and Task Token.

    Supported authentication methods (in priority order):
    1. API Key via X-API-Key header (if starts with 'wg-')
    2. API Key via Authorization: Bearer header (if starts with 'wg-')
    3. Standard JWT Token via Authorization: Bearer header
    4. Task Token via Authorization: Bearer header (fallback)

    Task tokens are special JWT tokens issued for task execution that contain
    task_id, subtask_id, user_id, and user_name. They are typically used by
    executors to access task-related resources.

    Args:
        db: Database session
        authorization: Authorization header value (Bearer token)
        x_api_key: X-API-Key header value

    Returns:
        Authenticated User object

    Raises:
        HTTPException: 401 if authentication fails
    """
    from app.core.auth_utils import is_api_key, verify_api_key
    from app.services.auth.task_token import verify_task_token

    with _get_tracer().start_as_current_span(
        "auth.get_current_user_jwt_apikey_tasktoken"
    ) as span:
        resolved_x_api_key = x_api_key_security or x_api_key
        # Priority 1: X-API-Key header
        if resolved_x_api_key and is_api_key(resolved_x_api_key):
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key")
                span.set_attribute(SpanAttributes.AUTH_SOURCE, "x_api_key_header")

            user = verify_api_key(db, resolved_x_api_key)
            if user:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
                return user

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(
                    SpanAttributes.AUTH_FAILURE_REASON, "invalid_api_key"
                )
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or expired API key",
                headers={"WWW-Authenticate": "Bearer"},
            )

        # Priority 2: Authorization Bearer header
        token = oauth2_token or extract_authorization_token(authorization)
        if token:
            # Check if it's an API Key in Bearer header
            if is_api_key(token):
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_METHOD, "api_key")
                    span.set_attribute(
                        SpanAttributes.AUTH_SOURCE, "authorization_header"
                    )

                user = verify_api_key(db, token)
                if user:
                    if is_telemetry_enabled():
                        span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                        span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                        span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                        _set_user_context(
                            user_id=str(user.id), user_name=user.user_name
                        )
                    return user

                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON, "invalid_api_key"
                    )
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Invalid or expired API key",
                    headers={"WWW-Authenticate": "Bearer"},
                )

            # Try standard JWT token first
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt")
                span.set_attribute(SpanAttributes.AUTH_SOURCE, "authorization_header")

            user = session_auth.optional_session_user(db, token)
            if user:
                if oauth2_token == token:
                    request.state.user_session_id = user.id
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                    span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                    span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                    _set_user_context(user_id=str(user.id), user_name=user.user_name)
                return user

            # Try task token as fallback
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_METHOD, "task_token")

            token_info = verify_task_token(token)
            if token_info:
                # Get user from database using user_id from task token
                user = db.query(User).filter(User.id == token_info.user_id).first()
                if user and user.is_active:
                    request.state.device_manager_execution_id = (
                        token_info.device_manager_execution_id
                    )
                    request.state.execution_task_identity = token_info
                    request.state.execution_task_id = token_info.task_id
                    request.state.execution_subtask_id = token_info.subtask_id
                    if is_telemetry_enabled():
                        span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                        span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                        span.set_attribute(SpanAttributes.USER_NAME, user.user_name)
                        span.set_attribute("auth.task_id", str(token_info.task_id))
                        _set_user_context(
                            user_id=str(user.id), user_name=user.user_name
                        )
                    logger.debug(
                        f"Task token auth successful: user={user.user_name}, "
                        f"task_id={token_info.task_id}"
                    )
                    return user

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, "invalid_token")
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Could not validate credentials",
                headers={"WWW-Authenticate": "Bearer"},
            )

        # No authentication provided
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
            span.set_attribute(
                SpanAttributes.AUTH_FAILURE_REASON, "missing_credentials"
            )
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing authentication credentials",
            headers={"WWW-Authenticate": "Bearer"},
        )


def get_personal_resource_user(
    request: Request,
    db: Session = Depends(get_db),
    user: User = Depends(get_current_user_jwt_apikey_tasktoken),
) -> User:
    """Only a personal execution can exercise the user's own resource grants."""
    from app.services.auth.task_token import is_project_group_task

    token = getattr(request.state, "execution_task_identity", None)
    if token is not None and is_project_group_task(db, token):
        raise HTTPException(
            status_code=403, detail="Personal resource access is unavailable"
        )
    return user


def get_current_user_optional(
    token: Optional[str] = Depends(oauth2_scheme_optional),
    db: Session = Depends(get_db),
) -> Optional[User]:
    if not token:
        return None
    user = session_auth.optional_session_user(db, token)
    if user is None or not user.is_active:
        return None
    if is_telemetry_enabled():
        _set_user_context(user_id=str(user.id), user_name=user.user_name)
    return user


def _legacy_get_current_user_optional(
    token: Optional[str] = Depends(oauth2_scheme_optional),
    db: Session = Depends(get_db),
) -> Optional[User]:
    """
    Get current authenticated user if a valid token is provided, otherwise return None.

    This is useful for endpoints that support both authenticated and unauthenticated access.

    Args:
        token: JWT token from Authorization header (optional)
        db: Database session

    Returns:
        User object if authenticated, None otherwise
    """
    if not token:
        return None

    with _get_tracer().start_as_current_span("auth.get_current_user_optional") as span:
        if is_telemetry_enabled():
            span.set_attribute(SpanAttributes.AUTH_METHOD, "jwt_optional")
            span.set_attribute(SpanAttributes.AUTH_TOKEN_TYPE, "bearer")
            span.set_attribute(SpanAttributes.AUTH_SOURCE, "authorization_header")

        try:
            # Verify token
            token_data = verify_token(token)
            username = token_data.get("username")

            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.USER_NAME, username)

            # Query user
            # Loading the session user must not decrypt optional Git credentials.
            user = db.query(User).filter(User.user_name == username).first()
            if user is None or not user.is_active:
                if is_telemetry_enabled():
                    span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                    span.set_attribute(
                        SpanAttributes.AUTH_FAILURE_REASON,
                        "user_not_found" if user is None else "user_inactive",
                    )
                return None

            # Set user context for tracing
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "success")
                span.set_attribute(SpanAttributes.USER_ID, str(user.id))
                _set_user_context(user_id=str(user.id), user_name=user.user_name)

            return user
        except HTTPException:
            # Token verification failed, return None instead of raising
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, "invalid_token")
            return None
        except Exception as e:
            if is_telemetry_enabled():
                span.set_attribute(SpanAttributes.AUTH_RESULT, "failure")
                span.set_attribute(SpanAttributes.AUTH_FAILURE_REASON, str(e)[:200])
            return None
