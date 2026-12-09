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
from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.core.config import settings
from app.core.distributed_lock import (
    DistributedLockUnavailableError,
    distributed_lock,
)
from app.models.kind import Kind
from app.services.connector_apps import (
    CONNECTOR_APP_NAMESPACE,
    CONNECTOR_APP_USER_ID,
    ConnectorApp,
    ConnectorAppService,
    create_connector_http_client,
)
from app.services.connector_oauth_discovery import DISCOVERY_TIMEOUT_SECONDS
from shared.utils.crypto import decrypt_sensitive_data, encrypt_sensitive_data

REGISTRATION_KIND = "ConnectorOAuthRegistration"
logger = logging.getLogger(__name__)


def callback_key(redirect_uri: str) -> str:
    return hashlib.sha256(redirect_uri.encode()).hexdigest()


def legacy_redirect_for(slug: str) -> str:
    redirect = settings.CONNECTOR_OAUTH_LEGACY_REDIRECT_URI
    if redirect and slug in map(
        str.strip, settings.CONNECTOR_OAUTH_LEGACY_SLUGS.split(",")
    ):
        return redirect
    return ""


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
    if spec.get("appId") != app.id or spec.get("epoch") != epoch(app):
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


def compatible_client(db: Session, app: ConnectorApp, key: str) -> dict | None:
    return _read(
        _rows(db).filter(Kind.name == key).order_by(Kind.id.desc()).first(), app
    )


def legacy_client(app: ConnectorApp) -> dict | None:
    return _decode(app.oauth_client_encrypted)


def save_registration(
    db: Session,
    app: ConnectorApp,
    key: str,
    client: dict,
    *,
    encrypted: str | None = None,
) -> dict:
    row = Kind(
        kind=REGISTRATION_KIND,
        namespace=CONNECTOR_APP_NAMESPACE,
        user_id=CONNECTOR_APP_USER_ID,
        name=key,
        is_active=True,
        json={
            "spec": {
                "appId": app.id,
                "epoch": epoch(app),
                "clientEncrypted": encrypted
                or encrypt_sensitive_data(json.dumps(client)),
            }
        },
    )
    db.add(row)
    db.flush()
    return {**client, "registration_id": row.id, "registration_epoch": epoch(app)}


def mark_registered(app: ConnectorApp, *, legacy_id: int | None = None) -> None:
    data = dict(app.row.json or {})
    spec = dict(data.get("spec") or {})
    if spec.get("oauthClientRegistered") and legacy_id is None:
        return
    spec["oauthClientRegistered"] = True
    if legacy_id is not None:
        spec["legacyDcrRegistrationId"] = legacy_id
    data["spec"] = spec
    app.row.json = data
    flag_modified(app.row, "json")


def refresh_client(
    db: Session, app: ConnectorApp, registration_id: int | None
) -> dict | None:
    legacy_id = app.legacy_dcr_registration_id
    chosen_id = registration_id if registration_id is not None else legacy_id
    if chosen_id is None:
        return None
    row = _rows(db).filter(Kind.id == chosen_id).first()
    client = _read(row, app)
    legacy_redirect = legacy_redirect_for(app.slug)
    if (legacy_redirect or registration_id is None) and (
        not client
        or chosen_id != legacy_id
        or (legacy_redirect and client.get("redirect_uri") != legacy_redirect)
        or (row.json.get("spec") or {}).get("clientEncrypted")
        != app.oauth_client_encrypted
    ):
        return None
    return client


def freeze_legacy_client(
    db: Session, app: ConnectorApp, redirect_uri: str, metadata: dict | None = None
) -> dict | None:
    """Copy the original client ciphertext without modifying any existing grant."""
    current = ConnectorAppService._row_to_app(
        ConnectorAppService._lock_app_row(db, app)
    )
    if current.legacy_dcr_registration_id is not None:
        frozen = refresh_client(db, current, None)
        db.rollback()
        return frozen if frozen and frozen.get("redirect_uri") == redirect_uri else None
    client = legacy_client(current)
    if not current.row.is_active or not _matches_registration(
        current,
        metadata if metadata is not None else (client or {}),
        client,
        redirect_uri,
    ):
        db.rollback()
        return None
    if not client.get("issuer") or not client.get("token_endpoint"):
        db.rollback()
        return None
    key = registration_key(current, client, redirect_uri)
    # Keep an existing profile record intact. The frozen client is authoritative
    # for the legacy grants even if another client was registered for that profile.
    if compatible_client(db, current, key) is not None:
        key = hashlib.sha256(f"legacy:{key}".encode()).hexdigest()
    snapshot = save_registration(
        db, current, key, client, encrypted=current.oauth_client_encrypted
    )
    mark_registered(current, legacy_id=snapshot["registration_id"])
    db.commit()
    return snapshot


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
    legacy_redirect = legacy_redirect_for(app.slug)
    if legacy_redirect:
        snapshot = (
            refresh_client(db, app, None)
            if app.legacy_dcr_registration_id is not None
            else freeze_legacy_client(db, app, legacy_redirect, metadata)
        )
        if _matches_registration(app, metadata, snapshot, legacy_redirect):
            return snapshot
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "Connector's legacy OAuth client no longer matches its configuration",
        )
    if preferred:
        client = bound_client(db, app, preferred)
        if _matches_registration(app, metadata, client):
            return client
    snapshot = refresh_client(db, app, None)
    if _matches_registration(app, metadata, snapshot):
        return snapshot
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
        async with distributed_lock.acquire_watchdog_context_async(
            lock_name,
            expire_seconds=60,
            require_redis=True,
        ) as acquired:
            if acquired:
                # Re-read after entering the lock: another instance may have
                # registered while this request waited for the lock.
                app = ConnectorAppService.get_app(db, app.id)
                _require_matching_app(app, metadata)
                key = registration_key(app, metadata, redirect_uri)
                stored = compatible_client(db, app, key)
                if stored:
                    return stored
                legacy = legacy_client(app)
                if app.legacy_dcr_registration_id is None and _matches_registration(
                    app, metadata, legacy
                ):
                    snapshot = freeze_legacy_client(db, app, redirect_uri, metadata)
                    if snapshot is not None:
                        return snapshot
                    raise HTTPException(
                        status.HTTP_409_CONFLICT,
                        "Connector app changed during legacy client adoption",
                    )
                return await register_dynamic_client(db, app, metadata)

        # The lock holder registers once; competing instances poll the shared
        # Kind row instead of registering duplicate OAuth clients.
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
    redirect_uri: str | None = None,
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
        and stored.get("redirect_uri")
        == (redirect_uri or settings.CONNECTOR_OAUTH_REDIRECT_URI)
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
    async with create_connector_http_client(
        timeout=httpx.Timeout(DISCOVERY_TIMEOUT_SECONDS)
    ) as client:
        response = await client.post(str(registration_endpoint), json=body)
        response.raise_for_status()
        payload = response.json()
    client_id = str(payload.get("client_id") or "")
    if not client_id:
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
    return _publish_registration(db, app, metadata, client_data)


def _publish_registration(
    db: Session, app: ConnectorApp, metadata: dict, client_data: dict
) -> dict:
    app_epoch = epoch(app)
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
