"""OAuth flows for user-scoped connector authorization."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import logging
import re
import secrets
import time
import uuid
from datetime import datetime, timedelta, timezone
from functools import partial
from typing import Literal
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx
from fastapi import HTTPException, status
from jose import JWTError, jwt
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from app.core.cache import cache_manager
from app.core.config import settings
from app.models.kind import Kind
from app.models.user import User
from app.schemas.connector import (
    ConnectorOAuthSessionCreateResponse,
    ConnectorOAuthSessionPollResponse,
)
from app.services import connector_oauth_registrations as registrations
from app.services import connector_refresh_lease as refresh_lease
from app.services.connector_apps import (
    CONNECTOR_APP_KIND,
    CONNECTOR_APP_NAMESPACE,
    CONNECTOR_APP_USER_ID,
    ConnectorApp,
    ConnectorAppService,
    create_connector_http_client,
)
from app.services.connector_connections import (
    ConnectorAuthorizationSuperseded,
    ConnectorConnection,
    connector_connection_service,
)
from app.services.connector_oauth_discovery import discover_connector_oauth

GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize"
GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token"
GITHUB_USER_URL = "https://api.github.com/user"
GITHUB_REVOKE_URL = "https://api.github.com/applications/{client_id}/token"
SESSION_KEY_PREFIX = "connector_oauth_session:"
EXTERNAL_LINK_KEY_CONTEXT = b"wegent:external-connector-authorization:v1"
EXTERNAL_LINK_AUDIENCE = "wegent-external-connector-authorization"
POLL_INTERVAL_SECONDS = 2
DISCOVERY_TIMEOUT_SECONDS = 15
logger = logging.getLogger(__name__)

ConnectorOAuthOutcome = Literal["success", "wework_desktop_success", "declined"]

REJECTED_REFRESH_ERRORS = {"invalid_grant", "bad_refresh_token"}


class _RejectedRefresh(ValueError):
    """The provider explicitly rejected the stored refresh grant."""


class _UncertainRefresh(RuntimeError):
    """The provider may have rotated the grant before the exchange failed."""


class _RefreshAppDisabled(RuntimeError):
    """The grant was renewed, but the disabled app must not use it."""


def _refresh_rejection_code(payload: object) -> str | None:
    code = payload.get("error") if isinstance(payload, dict) else None
    return code if isinstance(code, str) and code in REJECTED_REFRESH_ERRORS else None


async def _dynamic_token_response(
    client: httpx.AsyncClient, slug: str, endpoint: str, data: dict[str, str]
) -> httpx.Response:
    request = client.build_request(
        "POST",
        endpoint,
        headers={"Accept": "application/json", "Accept-Encoding": "identity"},
        data=data,
    )
    for hop in range(4):
        try:
            response = await client.send(request, stream=True, follow_redirects=False)
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            if hop:
                # The provider already received the original POST.
                raise _UncertainRefresh() from None
            raise
        try:
            redirected = response.next_request
            if (
                hop < 3
                and response.status_code in (307, 308)
                and redirected is not None
                and redirected.method == "POST"
                and not redirected.url.userinfo
                and (redirected.url.scheme, redirected.url.host, redirected.url.port)
                == (request.url.scheme, request.url.host, request.url.port)
            ):
                request = redirected
                continue
            if response.is_redirect or response.is_server_error:
                response.raise_for_status()
            # Avoid expanding a compressed block before the body limit can be checked.
            if (
                response.headers.get("content-encoding", "identity").strip().lower()
                != "identity"
            ):
                raise _UncertainRefresh("Unexpected encoding on token response")
            body = bytearray()
            async for chunk in response.aiter_bytes():
                if len(body) + len(chunk) > 64 * 1024:
                    raise _UncertainRefresh("Token response exceeded 64 KiB")
                body.extend(chunk)
            headers = response.headers
            return httpx.Response(
                response.status_code,
                headers=headers,
                content=bytes(body),
                request=request,
            )
        except (_UncertainRefresh, httpx.RequestError):
            _report_refresh_response_failure(slug, response, None)
            raise
        finally:
            await response.aclose()
    raise AssertionError("Token redirect limit was not enforced")


def _report_refresh_response_failure(
    slug: str, response: httpx.Response, code: str | None
) -> None:
    upstream_request_id = next(
        (
            value
            for name in ("x-acs-request-id", "x-request-id")
            if (value := response.headers.get(name))
            and re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", value)
        ),
        None,
    )
    logger.warning(
        "%s "
        "connector=%s upstream_http_status=%d oauth_error_code=%s "
        "upstream_request_id=%s trigger=automatic",
        (
            "connector token endpoint rejected the refresh token"
            if code is not None
            else "connector token endpoint did not return a usable grant"
        ),
        slug,
        response.status_code,
        code,
        upstream_request_id,
    )


def _session_key(session_id: str) -> str:
    return f"{SESSION_KEY_PREFIX}{session_id}"


def _state_secret() -> str:
    return settings.CONNECTOR_OAUTH_STATE_SECRET or settings.OIDC_STATE_SECRET_KEY


def _validate_external_authorization_ticket(
    ticket: str, *, app: ConnectorApp, user_id: int
) -> None:
    key = hmac.digest(settings.SECRET_KEY.encode(), EXTERNAL_LINK_KEY_CONTEXT, "sha256")
    try:
        claims = jwt.decode(
            ticket,
            key,
            algorithms=["HS256"],
            audience=EXTERNAL_LINK_AUDIENCE,
            options={"require_aud": True, "require_exp": True},
        )
        if int(claims["exp"]) <= int(time.time()):
            raise JWTError("Authorization ticket expired")
    except JWTError as exc:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "Connector authorization link is invalid or expired",
        ) from exc
    if claims.get("user_id") != user_id:
        raise HTTPException(
            status.HTTP_403_FORBIDDEN,
            "Connector authorization link belongs to another user",
        )
    if claims.get("app_id") != app.id or claims.get("slug") != app.slug:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "Connector authorization link does not match this app",
        )


def _require_github_config() -> None:
    if not settings.GITHUB_OAUTH_CLIENT_ID or not settings.GITHUB_OAUTH_CLIENT_SECRET:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "GitHub OAuth is not configured",
        )


def _pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).decode("ascii").rstrip("=")


def _authorization_url(endpoint: str, parameters: dict[str, str]) -> str:
    parsed = urlsplit(endpoint)
    query = dict(parse_qsl(parsed.query, keep_blank_values=True))
    query.update(parameters)
    return urlunsplit(parsed._replace(query=urlencode(query)))


class ConnectorOAuthService:
    """Create and complete OAuth sessions without exposing provider tokens."""

    @staticmethod
    def has_usable_grant(
        db: Session, app: ConnectorApp, connection: ConnectorConnection
    ) -> bool:
        """Whether the grant can be used or renewed with its bound client."""
        if app.slug != "github" and connection.oauth_registration_id is None:
            return connector_connection_service.is_usable(
                registrations.current_grant(db, app, connection.user_id)
            )
        if not connector_connection_service.is_usable(connection):
            return False
        if app.slug == "github":
            return True
        registration_id = connection.oauth_registration_id
        return (
            registration_id is not None
            and registrations.bound_client(db, app, registration_id) is not None
        )

    @staticmethod
    async def create_session(
        db: Session,
        *,
        slug: str,
        user_id: int,
        authorization_ticket: str | None = None,
        wework_desktop: bool = False,
    ) -> ConnectorOAuthSessionCreateResponse:
        app = ConnectorAppService.get_app_by_slug(db, slug)
        if not app:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Connector app not found")
        if app.auth_type != "oauth2":
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_ENTITY,
                "Connector app does not use OAuth",
            )
        external_disconnect_id = None
        if authorization_ticket is not None:
            _validate_external_authorization_ticket(
                authorization_ticket, app=app, user_id=user_id
            )
            connection = connector_connection_service.get(
                db, slug=slug, user_id=user_id, include_inactive=True
            )
            if (
                connection
                and connection.row.is_active
                and ConnectorOAuthService.has_usable_grant(db, app, connection)
            ):
                raise HTTPException(
                    status.HTTP_409_CONFLICT,
                    {"error_code": "CONNECTOR_ALREADY_AUTHORIZED"},
                )
            external_disconnect_id = (
                connection.oauth_disconnect_id if connection else ""
            )
        if slug != "github":
            return await ConnectorOAuthService._create_dynamic_session(
                db,
                app=app,
                user_id=user_id,
                external_disconnect_id=external_disconnect_id,
                wework_desktop=wework_desktop,
            )
        _require_github_config()
        now = int(time.time())
        ttl = settings.CONNECTOR_OAUTH_SESSION_TTL_SECONDS
        session_id = str(uuid.uuid4())
        poll_token = secrets.token_urlsafe(32)
        nonce = secrets.token_urlsafe(24)
        verifier = secrets.token_urlsafe(64)
        state = jwt.encode(
            {
                "sub": str(user_id),
                "connector": slug,
                "session_id": session_id,
                "nonce": nonce,
                "aud": "wegent-connector-oauth",
                "iat": now,
                "exp": now + ttl,
            },
            _state_secret(),
            algorithm=settings.ALGORITHM,
        )
        session_data = {
            "status": "pending",
            "app_id": app.id,
            "slug": slug,
            "user_id": user_id,
            "poll_token": poll_token,
            "nonce": nonce,
            "code_verifier": verifier,
            "oauth": "github",
            "wework_desktop": wework_desktop,
            "external": external_disconnect_id is not None,
            "oauth_disconnect_id": external_disconnect_id,
            "expires_at": now + ttl,
        }
        if not await cache_manager.set(
            _session_key(session_id), session_data, expire=ttl
        ):
            raise HTTPException(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                "Failed to create connector authorization session",
            )
        authorize_url = _authorization_url(
            GITHUB_AUTHORIZE_URL,
            {
                "client_id": settings.GITHUB_OAUTH_CLIENT_ID,
                "redirect_uri": settings.GITHUB_OAUTH_REDIRECT_URI,
                "scope": settings.GITHUB_OAUTH_SCOPES,
                "state": state,
                "code_challenge": _pkce_challenge(verifier),
                "code_challenge_method": "S256",
            },
        )
        return ConnectorOAuthSessionCreateResponse(
            session_id=session_id,
            poll_token=poll_token,
            authorize_url=authorize_url,
            expires_at=now + ttl,
            poll_interval_seconds=POLL_INTERVAL_SECONDS,
        )

    @staticmethod
    async def _create_dynamic_session(
        db: Session,
        *,
        app: ConnectorApp,
        user_id: int,
        external_disconnect_id: str | None = None,
        wework_desktop: bool = False,
    ) -> ConnectorOAuthSessionCreateResponse:
        connection = connector_connection_service.get(
            db, slug=app.slug, user_id=user_id, include_inactive=True
        )
        preferred = connection.oauth_registration_id if connection else None
        disconnect_id = connection.oauth_disconnect_id if connection else ""
        db.rollback()
        metadata = await discover_connector_oauth(app.mcp_url)
        client = await registrations.dynamic_client(
            db, app, metadata, preferred=preferred
        )
        db.rollback()
        now = int(time.time())
        ttl = settings.CONNECTOR_OAUTH_SESSION_TTL_SECONDS
        session_id = str(uuid.uuid4())
        poll_token = secrets.token_urlsafe(32)
        nonce = secrets.token_urlsafe(24)
        verifier = secrets.token_urlsafe(64)
        state = jwt.encode(
            {
                "sub": str(user_id),
                "connector": app.slug,
                "session_id": session_id,
                "nonce": nonce,
                "aud": "wegent-connector-oauth",
                "iat": now,
                "exp": now + ttl,
            },
            _state_secret(),
            algorithm=settings.ALGORITHM,
        )
        session_data = {
            "status": "pending",
            "app_id": app.id,
            "slug": app.slug,
            "user_id": user_id,
            "poll_token": poll_token,
            "nonce": nonce,
            "code_verifier": verifier,
            "oauth": "dynamic",
            "wework_desktop": wework_desktop,
            "external": external_disconnect_id is not None,
            "oauth_disconnect_id": (
                external_disconnect_id
                if external_disconnect_id is not None
                else disconnect_id
            ),
            "resource": app.mcp_url,
            "authorization_endpoint": metadata["authorization_endpoint"],
            "token_endpoint": metadata["token_endpoint"],
            "redirect_uri": client["redirect_uri"],
            "client_id": client["client_id"],
            "oauth_registration_id": client["registration_id"],
            "expires_at": now + ttl,
        }
        if not await cache_manager.set(
            _session_key(session_id), session_data, expire=ttl
        ):
            raise HTTPException(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                "Failed to create connector authorization session",
            )
        authorize_url = _authorization_url(
            metadata["authorization_endpoint"],
            {
                "response_type": "code",
                "client_id": client["client_id"],
                "redirect_uri": client["redirect_uri"],
                "scope": client.get("oauth_scope") or metadata.get("scope") or "",
                "resource": app.mcp_url,
                "state": state,
                "code_challenge": _pkce_challenge(verifier),
                "code_challenge_method": "S256",
            },
        )
        return ConnectorOAuthSessionCreateResponse(
            session_id=session_id,
            poll_token=poll_token,
            authorize_url=authorize_url,
            expires_at=now + ttl,
            poll_interval_seconds=POLL_INTERVAL_SECONDS,
        )

    @staticmethod
    async def poll_session(
        db: Session,
        *,
        session_id: str,
        poll_token: str,
        user_id: int,
    ) -> ConnectorOAuthSessionPollResponse:
        session = await ConnectorOAuthService._read_session(session_id)
        if (
            not secrets.compare_digest(str(session.get("poll_token") or ""), poll_token)
            or int(session.get("user_id") or 0) != user_id
        ):
            raise HTTPException(
                status.HTTP_401_UNAUTHORIZED,
                "Invalid connector authorization polling token",
            )
        current_status = str(session.get("status") or "pending")
        if current_status == "pending":
            return ConnectorOAuthSessionPollResponse(status="pending")
        if current_status == "declined":
            return ConnectorOAuthSessionPollResponse(status="declined")
        if current_status != "success":
            return ConnectorOAuthSessionPollResponse(
                status="failed",
                error=str(session.get("error") or "Connector authorization failed"),
            )
        slug = str(session["slug"])
        if session.get("oauth") == "dynamic":
            app = ConnectorAppService.get_app_by_slug(db, slug, refresh_snapshot=True)
            connection = (
                registrations.current_grant(db, app, user_id)
                if app is not None and app.id == session["app_id"]
                else None
            )
        else:
            connection = connector_connection_service.get(
                db, slug=slug, user_id=user_id
            )
        return ConnectorOAuthSessionPollResponse(
            status="success",
            connection=connector_connection_service.response(connection),
        )

    @staticmethod
    async def complete_callback(
        db: Session,
        *,
        code: str | None,
        state_token: str,
        provider_error: str | None = None,
    ) -> ConnectorOAuthOutcome:
        claims = ConnectorOAuthService._decode_state(state_token)
        session_id = str(claims["session_id"])
        session = await ConnectorOAuthService._read_session(session_id)
        ConnectorOAuthService._validate_callback_session(claims, session)
        if str(session.get("status")) != "pending":
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Connector authorization session has already completed",
            )
        if not code and not provider_error:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                "GitHub authorization code is missing",
            )
        remaining = max(1, int(session["expires_at"]) - int(time.time()))
        if not await cache_manager.setnx(
            f"{_session_key(session_id)}:callback", True, expire=remaining
        ):
            raise HTTPException(
                status.HTTP_409_CONFLICT,
                "Connector authorization callback is already being processed",
            )
        if provider_error:
            session.update({"status": "declined", "error": provider_error})
            await ConnectorOAuthService._write_session(session_id, session)
            return "declined"
        try:
            if str(session.get("oauth")) == "dynamic":
                if session.get("oauth_registration_id") is None:
                    raise HTTPException(
                        status.HTTP_409_CONFLICT,
                        "Connector authorization must be restarted",
                    )
                token_payload = await ConnectorOAuthService._exchange_dynamic_code(
                    session=session, code=code
                )
            else:
                token_payload = await ConnectorOAuthService._exchange_code(
                    code=code,
                    verifier=str(session["code_verifier"]),
                )
            access_token = str(token_payload.get("access_token") or "")
            if not access_token:
                raise ValueError("Connector did not return an access token")
            account_name = (
                await ConnectorOAuthService._fetch_github_login(access_token)
                if str(session.get("oauth")) == "github"
                else None
            )
            scope_value = str(token_payload.get("scope") or "")
            scopes = [value for value in scope_value.replace(",", " ").split() if value]
            expires_in = token_payload.get("expires_in")
            expires_at = (
                datetime.now(timezone.utc).replace(tzinfo=None)
                + timedelta(seconds=int(expires_in))
                if expires_in
                else None
            )
            app = ConnectorOAuthService._lock_callback_app(db, session)
            saved = connector_connection_service.save_oauth_connection(
                db,
                slug=str(session["slug"]),
                user_id=int(session["user_id"]),
                access_token=access_token,
                refresh_token=token_payload.get("refresh_token"),
                token_type=str(token_payload.get("token_type") or "bearer"),
                granted_scopes=scopes,
                external_account_name=account_name,
                expires_at=expires_at,
                oauth_registration_id=session.get("oauth_registration_id"),
                expected_oauth_disconnect_id=session.get("oauth_disconnect_id"),
                preserve_usable_connection=(
                    partial(ConnectorOAuthService.has_usable_grant, db, app)
                    if session.get("external") is True
                    else None
                ),
            )
            if saved is not None and str(session.get("oauth")) == "dynamic":
                logger.info(
                    "connector OAuth grant saved connector=%s connection_id=%s registration_id=%s",
                    saved.slug,
                    saved.row.id,
                    saved.oauth_registration_id,
                )
                await ConnectorOAuthService._cache_authorized_tools(db, session)
        except ConnectorAuthorizationSuperseded as exc:
            db.rollback()
            message = "Connector was disconnected during authorization"
            session.update({"status": "failed", "error": message})
            await ConnectorOAuthService._write_session(session_id, session)
            raise HTTPException(status.HTTP_409_CONFLICT, message) from exc
        except HTTPException:
            db.rollback()
            session.update(
                {"status": "failed", "error": "Connector app is unavailable"}
            )
            await ConnectorOAuthService._write_session(session_id, session)
            raise
        except (httpx.HTTPError, ValueError) as exc:
            db.rollback()
            session.update(
                {
                    "status": "failed",
                    "error": "Connector authorization could not be completed",
                }
            )
            await ConnectorOAuthService._write_session(session_id, session)
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY,
                "Connector authorization could not be completed",
            ) from exc
        session.update({"status": "success", "completed_at": int(time.time())})
        session.pop("code_verifier", None)
        await ConnectorOAuthService._write_session(session_id, session)
        if session.get("wework_desktop") is True:
            return "wework_desktop_success"
        return "success"

    @staticmethod
    def _lock_callback_app(db: Session, session: dict) -> ConnectorApp:
        """Consent for a removed/reconfigured app must not create a connection."""
        row = (
            db.query(Kind)
            .filter(
                Kind.id == session["app_id"],
                Kind.kind == CONNECTOR_APP_KIND,
                Kind.namespace == CONNECTOR_APP_NAMESPACE,
                Kind.name == session["slug"],
                Kind.user_id == CONNECTOR_APP_USER_ID,
                Kind.is_active,
            )
            .populate_existing()
            .with_for_update()
            .first()
        )
        user = db.get(User, int(session["user_id"]), populate_existing=True)
        if row is None or user is None or not user.is_active:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Connector app not found")
        app = ConnectorAppService._row_to_app(row)
        if not ConnectorAppService.is_visible_to_user(app, user):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Connector app not found")
        if app.auth_type != "oauth2" or (
            session.get("oauth") == "dynamic" and app.mcp_url != session["resource"]
        ):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "Connector app changed during authorization"
            )
        if session.get("oauth") == "dynamic":
            registration_id = session.get("oauth_registration_id")
            client = (
                registrations.bound_client(db, app, registration_id)
                if registration_id is not None
                else None
            )
            if (
                not client
                or client.get("client_id") != session.get("client_id")
                or client.get("redirect_uri") != session.get("redirect_uri")
                or client.get("token_endpoint") != session.get("token_endpoint")
                or client.get("oauth_scope") != app.oauth_scope
            ):
                raise HTTPException(
                    status.HTTP_409_CONFLICT, "Connector OAuth registration changed"
                )
        return app

    @staticmethod
    async def _cache_authorized_tools(db: Session, session: dict) -> None:
        """Populate last-known tools without turning discovery into an auth failure."""
        try:
            app = ConnectorAppService.get_app_by_slug(db, str(session["slug"]))
            user = db.get(User, int(session["user_id"]))
            if not app or not user:
                return
            from app.services.connector_runtime import connector_runtime_service

            await connector_runtime_service.refresh_tool_summary_cache(db, app, user)
        except Exception as exc:
            logger.warning(
                "Failed to cache tools for connector '%s' after authorization: %s",
                session.get("slug"),
                exc,
            )

    @staticmethod
    async def disconnect(db: Session, *, slug: str, user_id: int) -> bool:
        connection = connector_connection_service.get(db, slug=slug, user_id=user_id)
        if not connection:
            return False
        token = connection.access_token()
        if slug == "github" and token and settings.GITHUB_OAUTH_CLIENT_ID:
            try:
                async with create_connector_http_client(
                    timeout=httpx.Timeout(10)
                ) as client:
                    await client.request(
                        "DELETE",
                        GITHUB_REVOKE_URL.format(
                            client_id=settings.GITHUB_OAUTH_CLIENT_ID
                        ),
                        auth=(
                            settings.GITHUB_OAUTH_CLIENT_ID,
                            settings.GITHUB_OAUTH_CLIENT_SECRET,
                        ),
                        json={"access_token": token},
                        headers={"Accept": "application/vnd.github+json"},
                    )
            except httpx.HTTPError:
                pass
        return connector_connection_service.disconnect(db, slug=slug, user_id=user_id)

    @staticmethod
    async def refresh_connection(
        db: Session,
        connection: ConnectorConnection,
    ) -> ConnectorConnection | None:
        if connection.slug == "github":
            return await ConnectorOAuthService._exchange_refresh(db, connection)
        if not connection.can_refresh:
            return None
        app = ConnectorAppService.get_app_by_slug(
            db, connection.slug, refresh_snapshot=True
        )
        client = (
            registrations.bound_client(db, app, connection.oauth_registration_id)
            if app is not None and connection.oauth_registration_id is not None
            else None
        )
        if app is None or client is None:
            return None
        connection_id = connection.row.id
        outcome, owner = refresh_lease.claim(
            db, connection_id, connection.refresh_token_encrypted
        )
        if outcome == "expired":
            return None
        if owner is None:
            for delay in (0.15, 0.3, 0.55):
                await asyncio.sleep(delay)
                current = registrations.current_grant(db, app, connection.user_id)
                db.rollback()
                if current is None:
                    return None
                if connector_connection_service.response(current).status == "connected":
                    return current
                if not current.refresh_token_encrypted:
                    return None
            return None
        try:
            result = await asyncio.wait_for(
                ConnectorOAuthService._exchange_refresh(db, connection, client, app),
                timeout=30,
            )
        except _RefreshAppDisabled:
            db.rollback()
            return None
        except (asyncio.TimeoutError, _UncertainRefresh):
            db.rollback()
            logger.warning(
                "connector refresh outcome unknown connector=%s connection_id=%s",
                connection.slug,
                connection_id,
            )
            return None
        except (Exception, asyncio.CancelledError):
            # A cancelled exchange or failed local write may have consumed the
            # token. Retain the lease for the next attempt to mark it expired.
            db.rollback()
            raise
        # Saving a replacement grant drops the lease in the same write.
        if result is not None and (
            (result.row.json or {}).get("spec", {}).get("oauthRefreshOwner") != owner
        ):
            db.rollback()
        else:
            refresh_lease.release(db, connection_id, owner)
        return result

    @staticmethod
    async def _exchange_refresh(
        db: Session,
        connection: ConnectorConnection,
        dynamic_client: dict | None = None,
        dynamic_app: ConnectorApp | None = None,
    ) -> ConnectorConnection | None:
        refresh_token = connection.refresh_token()
        if not refresh_token:
            return None
        # Every write below is conditional on this grant still being stored.
        # Two refreshes, a re-authorization or a disconnect can race the token
        # endpoint call; the older result must never overwrite the newer state.
        grant = connection.refresh_token_encrypted or ""
        registration_id = dynamic_client["registration_id"] if dynamic_client else None
        try:
            if connection.slug == "github":
                _require_github_config()
                token_endpoint = GITHUB_TOKEN_URL
                data = {
                    "client_id": settings.GITHUB_OAUTH_CLIENT_ID,
                    "client_secret": settings.GITHUB_OAUTH_CLIENT_SECRET,
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                }
            else:
                if dynamic_client is None:
                    return None
                token_endpoint = str(dynamic_client["token_endpoint"])
                data = {
                    "client_id": str(dynamic_client["client_id"]),
                    "grant_type": "refresh_token",
                    "refresh_token": refresh_token,
                }
                resource = str(dynamic_client.get("resource") or "")
                if resource:
                    data["resource"] = resource
            async with create_connector_http_client(
                timeout=httpx.Timeout(DISCOVERY_TIMEOUT_SECONDS),
                follow_redirects=connection.slug == "github",
            ) as client:
                if registration_id:
                    response = await _dynamic_token_response(
                        client, connection.slug, token_endpoint, data
                    )
                else:
                    response = await client.post(
                        token_endpoint,
                        headers={"Accept": "application/json"},
                        data=data,
                    )
                response.raise_for_status()
                try:
                    payload = response.json()
                except ValueError:
                    _report_refresh_response_failure(connection.slug, response, None)
                    if registration_id:
                        raise _UncertainRefresh() from None
                    raise
            if (
                registration_id
                and isinstance(payload, dict)
                and payload.get("refresh_token") is not None
                and payload.get("error") is not None
            ):
                _report_refresh_response_failure(connection.slug, response, None)
                raise _UncertainRefresh()
            if code := _refresh_rejection_code(payload):
                _report_refresh_response_failure(connection.slug, response, code)
                raise _RejectedRefresh("Connector rejected the refresh grant")
            if not isinstance(payload, dict):
                _report_refresh_response_failure(connection.slug, response, None)
                if registration_id:
                    raise _UncertainRefresh()
                raise ValueError("Connector returned an invalid token payload")
            access_token = payload.get("access_token")
            rotated_refresh = payload.get("refresh_token")
            provider_error = payload.get("error")
            has_provider_error = isinstance(provider_error, str) and bool(
                provider_error.strip()
            )
            if (
                not isinstance(access_token, str)
                or not access_token
                or (
                    rotated_refresh is not None
                    and (not isinstance(rotated_refresh, str) or not rotated_refresh)
                )
                or provider_error
            ):
                _report_refresh_response_failure(connection.slug, response, None)
                if registration_id and not has_provider_error:
                    raise _UncertainRefresh()
                raise ValueError("Connector token refresh failed")
            scope_value = str(payload.get("scope") or "")
            scopes = (
                [value for value in scope_value.replace(",", " ").split() if value]
                if scope_value
                else connection.granted_scopes
            )
            expires_in = payload.get("expires_in")
            try:
                seconds = None
                if expires_in is not None:
                    if type(expires_in) not in (int, str):
                        raise ValueError("invalid expiry type")
                    seconds = int(expires_in)
                    if seconds < 0:
                        raise ValueError("negative expiry")
                expires_at = (
                    datetime.now(timezone.utc).replace(tzinfo=None)
                    + timedelta(seconds=seconds)
                    if seconds is not None
                    else None
                )
            except (TypeError, ValueError, OverflowError):
                _report_refresh_response_failure(connection.slug, response, None)
                if registration_id:
                    raise _UncertainRefresh() from None
                raise ValueError("Connector returned an invalid expiry") from None
            app_enabled = True
            if dynamic_app is not None:
                try:
                    # Refreshes share this lock. App edits still wait for the grant write.
                    current = ConnectorAppService._row_to_app(
                        ConnectorAppService._lock_app_row(db, dynamic_app, read=True)
                    )
                except HTTPException as error:
                    if error.status_code != status.HTTP_404_NOT_FOUND:
                        raise
                    raise _UncertainRefresh() from None
                if (
                    registrations.epoch(current) != dynamic_client["registration_epoch"]
                    or not current.row.is_active
                    or current.auth_type != "oauth2"
                ):
                    raise _UncertainRefresh()
                app_enabled = current.enabled
            saved = connector_connection_service.save_oauth_connection(
                db,
                slug=connection.slug,
                user_id=connection.user_id,
                access_token=access_token,
                refresh_token=rotated_refresh or refresh_token,
                token_type=str(payload.get("token_type") or connection.token_type),
                granted_scopes=scopes,
                external_account_name=connection.external_account_name,
                expires_at=expires_at,
                expected_refresh_token_encrypted=grant,
                expected_access_token_encrypted=connection.access_token_encrypted,
                oauth_registration_id=registration_id,
            )
            # A late rotation still belongs to this grant, even while use is paused.
            if not app_enabled:
                raise _RefreshAppDisabled()
            if saved is not None:
                return saved
            return connector_connection_service.get(
                db, slug=connection.slug, user_id=connection.user_id
            )
        except httpx.HTTPStatusError as error:
            # Rate limiting and other transient answers must not invalidate a
            # refresh token the user could reuse once the upstream recovers.
            code = None
            http_status = error.response.status_code
            if 400 <= http_status < 500:
                try:
                    failure = error.response.json()
                    if (
                        registration_id
                        and isinstance(failure, dict)
                        and failure.get("refresh_token") is not None
                    ):
                        _report_refresh_response_failure(
                            connection.slug, error.response, None
                        )
                        raise _UncertainRefresh()
                    # A redirect may include an arbitrary body. Only a client
                    # error from the token endpoint can reject the grant.
                    if http_status != 429:
                        code = _refresh_rejection_code(failure)
                except ValueError:
                    pass
            _report_refresh_response_failure(connection.slug, error.response, code)
            if registration_id and http_status >= 500:
                raise _UncertainRefresh() from None
            return ConnectorOAuthService._record_refresh_failure(
                db,
                connection,
                grant=grant,
                clear_refresh_token=code is not None,
            )
        except _RejectedRefresh:
            return ConnectorOAuthService._record_refresh_failure(
                db, connection, grant=grant, clear_refresh_token=True
            )
        except ValueError:
            # Malformed payloads and configuration errors do not revoke grants.
            return ConnectorOAuthService._record_refresh_failure(
                db, connection, grant=grant, clear_refresh_token=False
            )
        except httpx.HTTPError as error:
            logger.warning(
                "connector token endpoint request failed "
                "connector=%s failure=%s trigger=automatic",
                connection.slug,
                type(error).__name__,
            )
            if registration_id and not isinstance(
                error, (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout)
            ):
                raise _UncertainRefresh() from None
            return ConnectorOAuthService._record_refresh_failure(
                db, connection, grant=grant, clear_refresh_token=False
            )

    @staticmethod
    def _record_refresh_failure(
        db: Session,
        connection: ConnectorConnection,
        *,
        grant: str,
        clear_refresh_token: bool,
    ) -> ConnectorConnection | None:
        """Record a vetoed refresh unless a newer grant already replaced it.

        A superseded request returns the current connection so the caller can
        use the credentials another request just committed; the refresh that
        actually failed returns ``None`` and lets the caller ask for consent.
        """
        try:
            recorded = connector_connection_service.reject_refresh_if_current(
                db,
                connection=connection,
                expected_refresh_token_encrypted=grant,
                clear_refresh_token=clear_refresh_token,
            )
        except SQLAlchemyError:
            if clear_refresh_token:
                logger.error(
                    "could not clear rejected connector refresh token connector=%s",
                    connection.slug,
                )
            raise
        if clear_refresh_token:
            logger.info(
                "rejected connector refresh token cleanup completed connector=%s cleared=%s",
                connection.slug,
                recorded is not None,
            )
        if recorded is not None:
            return None
        return connector_connection_service.get(
            db, slug=connection.slug, user_id=connection.user_id
        )

    @staticmethod
    async def _exchange_code(*, code: str, verifier: str) -> dict:
        async with create_connector_http_client(timeout=httpx.Timeout(15)) as client:
            response = await client.post(
                GITHUB_TOKEN_URL,
                headers={"Accept": "application/json"},
                data={
                    "client_id": settings.GITHUB_OAUTH_CLIENT_ID,
                    "client_secret": settings.GITHUB_OAUTH_CLIENT_SECRET,
                    "code": code,
                    "redirect_uri": settings.GITHUB_OAUTH_REDIRECT_URI,
                    "code_verifier": verifier,
                },
            )
            response.raise_for_status()
            payload = response.json()
        if payload.get("error"):
            raise ValueError(str(payload.get("error_description") or payload["error"]))
        return payload

    @staticmethod
    async def _exchange_dynamic_code(
        *,
        session: dict,
        code: str,
    ) -> dict:
        async with create_connector_http_client(
            timeout=httpx.Timeout(DISCOVERY_TIMEOUT_SECONDS)
        ) as client:
            response = await client.post(
                str(session["token_endpoint"]),
                data={
                    "grant_type": "authorization_code",
                    "client_id": str(session["client_id"]),
                    "code": code,
                    "redirect_uri": str(session["redirect_uri"]),
                    "code_verifier": str(session["code_verifier"]),
                    "resource": str(session["resource"]),
                },
            )
            response.raise_for_status()
            payload = response.json()
        if not isinstance(payload, dict):
            raise ValueError("Connector token endpoint returned an invalid payload")
        if payload.get("error"):
            raise ValueError(str(payload.get("error_description") or "token exchange"))
        if not payload.get("access_token"):
            raise ValueError("Connector did not return an access token")
        return payload

    @staticmethod
    async def _fetch_github_login(access_token: str) -> str:
        async with create_connector_http_client(timeout=httpx.Timeout(15)) as client:
            response = await client.get(
                GITHUB_USER_URL,
                headers={
                    "Accept": "application/vnd.github+json",
                    "Authorization": f"Bearer {access_token}",
                    "X-GitHub-Api-Version": "2022-11-28",
                },
            )
            response.raise_for_status()
            payload = response.json()
        login = payload.get("login")
        if not isinstance(login, str) or not login:
            raise ValueError("GitHub account login is missing")
        return login

    @staticmethod
    def _decode_state(state_token: str) -> dict:
        try:
            return jwt.decode(
                state_token,
                _state_secret(),
                algorithms=[settings.ALGORITHM],
                audience="wegent-connector-oauth",
            )
        except JWTError as exc:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                "Invalid or expired connector OAuth state",
            ) from exc

    @staticmethod
    def _validate_callback_session(claims: dict, session: dict) -> None:
        if (
            str(claims.get("connector")) != str(session.get("slug"))
            or int(claims.get("sub") or 0) != int(session.get("user_id") or 0)
            or not secrets.compare_digest(
                str(claims.get("nonce") or ""),
                str(session.get("nonce") or ""),
            )
        ):
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                "Connector OAuth state does not match the session",
            )

    @staticmethod
    async def _read_session(session_id: str) -> dict:
        try:
            uuid.UUID(session_id, version=4)
        except ValueError as exc:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                "Invalid connector authorization session",
            ) from exc
        session = await cache_manager.get(_session_key(session_id))
        if not isinstance(session, dict):
            raise HTTPException(
                status.HTTP_404_NOT_FOUND,
                "Connector authorization session expired or was not found",
            )
        return session

    @staticmethod
    async def _write_session(session_id: str, session: dict) -> None:
        remaining = max(1, int(session.get("expires_at") or 0) - int(time.time()))
        if not await cache_manager.set(
            _session_key(session_id), session, expire=remaining
        ):
            raise HTTPException(
                status.HTTP_500_INTERNAL_SERVER_ERROR,
                "Failed to update connector authorization session",
            )


connector_oauth_service = ConnectorOAuthService()
