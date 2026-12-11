# SPDX-FileCopyrightText: 2026 Weibo, Inc.
# SPDX-License-Identifier: Apache-2.0

"""Versioned dynamic OAuth client registrations in the connector catalog."""

import asyncio
import hashlib
import json
import logging
import time

import httpx
from fastapi import HTTPException, status
from sqlalchemy import case, text
from sqlalchemy.orm import Session, aliased
from sqlalchemy.orm.attributes import flag_modified

from app.core.config import settings
from app.core.distributed_lock import (
    DistributedLockUnavailableError,
    distributed_lock,
)
from app.models.kind import Kind
from app.services.connector_apps import (
    CONNECTOR_APP_KIND,
    CONNECTOR_APP_NAMESPACE,
    CONNECTOR_APP_USER_ID,
    ConnectorApp,
    ConnectorAppService,
    create_connector_http_client,
)
from app.services.connector_connections import (
    CONNECTOR_CONNECTION_KIND,
    CONNECTOR_CONNECTION_NAMESPACE,
    ConnectorConnection,
    connector_connection_service,
)
from app.services.connector_oauth_discovery import DISCOVERY_TIMEOUT_SECONDS
from shared.utils.crypto import decrypt_sensitive_data, encrypt_sensitive_data

REGISTRATION_KIND = "ConnectorOAuthRegistration"
logger = logging.getLogger(__name__)


def callback_key(redirect_uri: str) -> str:
    return hashlib.sha256(redirect_uri.encode()).hexdigest()


def epoch(app: ConnectorApp) -> str:
    return str((app.row.json or {}).get("spec", {}).get("oauthClientEpoch") or "")


def registration_key(app: ConnectorApp, metadata: dict, redirect_uri: str) -> str:
    profile = [
        app.id,
        epoch(app),
        redirect_uri,
        metadata.get("issuer"),
        metadata.get("resource"),
        metadata.get("token_endpoint"),
        app.oauth_scope,
    ]
    return hashlib.sha256(json.dumps(profile).encode()).hexdigest()


def _decode(encoded: str | None) -> dict | None:
    if not encoded:
        return None
    try:
        value = json.loads(decrypt_sensitive_data(encoded))
    except (TypeError, ValueError):
        return None
    return value if isinstance(value, dict) else None


def _rows(db: Session):
    return db.query(Kind).filter(
        Kind.kind == REGISTRATION_KIND,
        Kind.namespace == CONNECTOR_APP_NAMESPACE,
        Kind.user_id == CONNECTOR_APP_USER_ID,
        Kind.is_active,
    )


def _read(row: Kind | None, app: ConnectorApp) -> dict | None:
    if row is None or not app.enabled or app.auth_type != "oauth2":
        return None
    spec = (row.json or {}).get("spec") or {}
    app_id = spec.get("appId")
    if type(app_id) is not int or app_id != app.id or spec.get("epoch") != epoch(app):
        return None
    client = _decode(spec.get("clientEncrypted"))
    if (
        not client
        or not client.get("client_id")
        or client.get("resource") != app.mcp_url
    ):
        return None
    return {**client, "registration_id": row.id, "registration_epoch": spec["epoch"]}


def bound_client(db: Session, app: ConnectorApp, registration_id: int) -> dict | None:
    return _read(_rows(db).filter(Kind.id == registration_id).first(), app)


def current_grant(
    db: Session, app: ConnectorApp, user_id: int
) -> ConnectorConnection | None:
    """Load a credential and verify the current registration owner in one read."""
    registration = aliased(Kind)
    current_app = aliased(Kind)
    registration_spec = registration.json["spec"]
    app_spec = current_app.json["spec"]
    row = (
        db.query(
            Kind,
            registration.id,
            registration_spec["appId"],
            registration_spec["epoch"],
            app_spec["oauthClientEpoch"],
            app_spec["enabled"],
            app_spec["mcpUrl"],
            case(
                (registration.id.is_(None), app_spec["oauthClientEncrypted"]),
                else_=None,
            ),
        )
        .select_from(Kind)
        .outerjoin(
            registration,
            (registration.id == Kind.json["spec"]["oauthRegistrationId"].as_integer())
            & (registration.kind == REGISTRATION_KIND)
            & (registration.namespace == CONNECTOR_APP_NAMESPACE)
            & (registration.user_id == CONNECTOR_APP_USER_ID)
            & registration.is_active,
        )
        .join(current_app, current_app.id == app.id)
        .filter(
            Kind.kind == CONNECTOR_CONNECTION_KIND,
            Kind.namespace == CONNECTOR_CONNECTION_NAMESPACE,
            Kind.name == app.slug,
            Kind.user_id == user_id,
            Kind.is_active,
            current_app.kind == CONNECTOR_APP_KIND,
            current_app.namespace == CONNECTOR_APP_NAMESPACE,
            current_app.user_id == CONNECTOR_APP_USER_ID,
            current_app.name == app.slug,
            current_app.is_active,
            app_spec["authType"].as_string() == "oauth2",
        )
        .populate_existing()
        .first()
    )
    if row is None:
        return None
    (
        grant,
        registration_id,
        owner,
        registered_epoch,
        current_epoch,
        enabled,
        resource,
        legacy_client,
    ) = row
    connection = connector_connection_service._row_to_connection(grant)
    if enabled not in (None, True) or resource != app.mcp_url:
        return None
    if registration_id is None:
        connection.allow_legacy_access(current_epoch, legacy_client)
        return connection if connection.legacy_access_allowed else None
    if (
        connection.oauth_registration_id != registration_id
        or type(owner) is not int
        or owner != app.id
        or not isinstance(registered_epoch, str)
        or registered_epoch != str(current_epoch or "")
    ):
        return None
    return connection


def binding_owners(
    db: Session, registration_ids: set[int]
) -> dict[int, tuple[int, str]]:
    """Read registration ownership for a catalog without loading credentials."""
    if not registration_ids:
        return {}
    spec = Kind.json["spec"]
    rows = (
        _rows(db)
        .filter(Kind.id.in_(registration_ids))
        .with_entities(Kind.id, spec["appId"], spec["epoch"])
        .all()
    )
    return {
        row_id: (app_id, epoch_value)
        for row_id, app_id, epoch_value in rows
        if type(app_id) is int and isinstance(epoch_value, str)
    }


def _name_prefix(app_id: int) -> str:
    return f"dcr:{app_id}:"


def delete_app_registrations(db: Session, app_id: int) -> None:
    """Delete all epochs after the caller locks the owning app row."""
    prefix = _name_prefix(app_id)
    # Both optimizers can otherwise scan the whole registration catalog using
    # the kind/namespace index. Restrict the delete to the app's name range.
    if db.get_bind().dialect.name == "sqlite":
        target = "DELETE FROM kinds INDEXED BY idx_kinds_name_kind_ns_active"
        ownership = (
            "name GLOB :pattern AND json_extract(json, '$.spec.appId') = :app_id"
        )
        pattern = f"{prefix}*"
    else:
        target = "DELETE kinds FROM kinds FORCE INDEX (idx_kinds_name_kind_ns_active)"
        ownership = (
            "name LIKE :pattern AND JSON_EXTRACT(json, '$.spec.appId') "
            "= CAST(:app_id AS JSON)"
        )
        pattern = f"{prefix}%"
    db.execute(
        text(
            f"{target} WHERE {ownership} "
            "AND kind = :kind AND namespace = :namespace AND user_id = :user_id"
        ),
        {
            "pattern": pattern,
            "app_id": app_id,
            "kind": REGISTRATION_KIND,
            "namespace": CONNECTOR_APP_NAMESPACE,
            "user_id": CONNECTOR_APP_USER_ID,
        },
    )


def compatible_client(db: Session, app: ConnectorApp, key: str) -> dict | None:
    return _read(
        _rows(db)
        .filter(Kind.name == f"{_name_prefix(app.id)}{key}")
        .order_by(Kind.id.desc())
        .first(),
        app,
    )


def save_registration(
    db: Session,
    app: ConnectorApp,
    key: str,
    client: dict,
) -> dict:
    row = Kind(
        kind=REGISTRATION_KIND,
        namespace=CONNECTOR_APP_NAMESPACE,
        user_id=CONNECTOR_APP_USER_ID,
        name=f"{_name_prefix(app.id)}{key}",
        is_active=True,
        json={
            "spec": {
                "appId": app.id,
                "epoch": epoch(app),
                "clientEncrypted": encrypt_sensitive_data(json.dumps(client)),
            }
        },
    )
    db.add(row)
    db.flush()
    return {**client, "registration_id": row.id, "registration_epoch": epoch(app)}


def mark_registered(app: ConnectorApp) -> None:
    data = dict(app.row.json or {})
    spec = dict(data.get("spec") or {})
    if spec.get("oauthClientRegistered"):
        return
    spec["oauthClientRegistered"] = True
    data["spec"] = spec
    app.row.json = data
    flag_modified(app.row, "json")


async def dynamic_client(
    db: Session,
    app: ConnectorApp,
    metadata: dict,
    *,
    preferred: int | None = None,
) -> dict:
    app = ConnectorAppService.get_app(db, app.id)
    _require_matching_app(app, metadata)
    redirect_uri = settings.CONNECTOR_OAUTH_REDIRECT_URI
    if preferred:
        client = bound_client(db, app, preferred)
        if _matches_registration(app, metadata, client):
            return client
    key = registration_key(app, metadata, redirect_uri)
    stored = compatible_client(db, app, key)
    if stored:
        app = ConnectorAppService.get_app(db, app.id)
        _require_matching_app(app, metadata)
        current_key = registration_key(app, metadata, redirect_uri)
        if key == current_key:
            return stored
        key = current_key
    try:
        return await _register_once(db, app, metadata, redirect_uri, key)
    except DistributedLockUnavailableError as error:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Connector OAuth client registration is temporarily unavailable",
        ) from error


async def _register_once(
    db: Session, app: ConnectorApp, metadata: dict, redirect_uri: str, key: str
) -> dict:
    lock_name = f"connector-oauth-client:{app.id}:{callback_key(redirect_uri)}"
    deadline = time.monotonic() + DISCOVERY_TIMEOUT_SECONDS
    delay = 0.2
    while True:
        # A previous poll may have opened a read transaction.
        db.rollback()
        async with distributed_lock.acquire_watchdog_context_async(
            lock_name,
            expire_seconds=60,
            require_redis=True,
        ) as acquired:
            if acquired:
                try:
                    # Another instance may have registered before we acquired the lock.
                    app = ConnectorAppService.get_app(db, app.id)
                    _require_matching_app(app, metadata)
                    key = registration_key(app, metadata, redirect_uri)
                    stored = compatible_client(db, app, key)
                    if stored:
                        return stored
                    return await register_dynamic_client(db, app, metadata)
                finally:
                    db.rollback()

        await asyncio.sleep(delay)
        delay = min(delay * 2, 2.0)
        stored = compatible_client(db, app, key)
        if stored:
            app = ConnectorAppService.get_app(db, app.id)
            _require_matching_app(app, metadata)
            current_key = registration_key(app, metadata, redirect_uri)
            if key == current_key:
                return stored
            key = current_key
        if time.monotonic() >= deadline:
            raise HTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "Connector OAuth client registration is in progress",
            )


def _require_matching_app(app: ConnectorApp, metadata: dict) -> None:
    if (
        not app.enabled
        or app.auth_type != "oauth2"
        or app.mcp_url != metadata.get("resource")
    ):
        raise HTTPException(
            status.HTTP_409_CONFLICT, "Connector app changed during OAuth discovery"
        )


def _matches_registration(
    app: ConnectorApp,
    metadata: dict,
    stored: dict | None,
) -> bool:
    return bool(
        stored
        and stored.get("client_id")
        and app.enabled
        and app.auth_type == "oauth2"
        and app.mcp_url == metadata.get("resource")
        and stored.get("issuer") == metadata.get("issuer")
        and stored.get("resource") == metadata.get("resource")
        and stored.get("token_endpoint") == metadata.get("token_endpoint")
        and stored.get("oauth_scope", app.oauth_scope) == app.oauth_scope
        and stored.get("redirect_uri") == settings.CONNECTOR_OAUTH_REDIRECT_URI
    )


async def register_dynamic_client(
    db: Session,
    app: ConnectorApp,
    metadata: dict,
) -> dict:
    registration_endpoint = metadata.get("registration_endpoint")
    if not registration_endpoint:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            "Connector OAuth server does not support client registration",
        )
    body = {
        "client_name": "Wegent",
        "redirect_uris": [settings.CONNECTOR_OAUTH_REDIRECT_URI],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    }
    if app.oauth_scope:
        body["scope"] = app.oauth_scope
    app_epoch = epoch(app)
    db.rollback()
    try:
        async with create_connector_http_client(
            timeout=httpx.Timeout(DISCOVERY_TIMEOUT_SECONDS)
        ) as client:
            response = await client.post(str(registration_endpoint), json=body)
            response.raise_for_status()
            payload = response.json()
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            "Connector OAuth client registration failed",
        ) from exc
    client_id = payload.get("client_id") if isinstance(payload, dict) else None
    if not isinstance(client_id, str) or not client_id.strip():
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            "Connector OAuth client registration failed",
        )
    client_data = {
        "issuer": metadata["issuer"],
        "resource": metadata["resource"],
        "authorization_endpoint": metadata["authorization_endpoint"],
        "token_endpoint": metadata["token_endpoint"],
        "registration_endpoint": registration_endpoint,
        "redirect_uri": settings.CONNECTOR_OAUTH_REDIRECT_URI,
        "client_id": client_id,
        "oauth_scope": app.oauth_scope,
    }
    return _publish_registration(db, app, metadata, client_data, app_epoch=app_epoch)


def _publish_registration(
    db: Session, app: ConnectorApp, metadata: dict, client_data: dict, *, app_epoch: str
) -> dict:
    oauth_scope = app.oauth_scope
    # Registration waits on an external server. Re-read under the same app
    # lock as administrator edits before merging the client into its spec.
    # A late response must not undo an edit or bind an old client to a
    # replacement resource.
    current = ConnectorAppService._row_to_app(
        ConnectorAppService._lock_app_row(db, app)
    )
    if (
        not current.row.is_active
        or not current.enabled
        or current.auth_type != "oauth2"
        or current.mcp_url != metadata["resource"]
        or epoch(current) != app_epoch
        or current.oauth_scope != oauth_scope
    ):
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "Connector app changed during client registration",
        )
    key = registration_key(current, metadata, client_data["redirect_uri"])
    client = compatible_client(db, current, key)
    created = client is None
    if client is None:
        client = save_registration(db, current, key, client_data)
    mark_registered(current)
    db.commit()
    if created:
        logger.info(
            "connector OAuth registration saved connector=%s registration_id=%s callback_fingerprint=%s client_fingerprint=%s",
            current.slug,
            client["registration_id"],
            callback_key(client["redirect_uri"]),
            hashlib.sha256(client["client_id"].encode()).hexdigest(),
        )
    return client
