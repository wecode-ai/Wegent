# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Built-in connector apps with vendor-fixed OAuth endpoints.

DingTalk hosts these MCP servers itself, so users never need to paste a URL:
the administrator publishes the app once and every user authorizes their own
account through the same connector OAuth flow.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Sequence
from dataclasses import dataclass
from importlib.resources import files
from types import SimpleNamespace

from sqlalchemy.orm import Session
from sqlalchemy.orm.attributes import flag_modified

from app.models.kind import Kind
from app.models.system_config import SystemConfig
from app.schemas.connector import ConnectorAppWrite
from app.services.connector_apps import (
    CONNECTOR_APP_KIND,
    CONNECTOR_APP_NAMESPACE,
    CONNECTOR_APP_USER_ID,
    ConnectorApp,
    ConnectorAppService,
)

logger = logging.getLogger(__name__)

BUILTIN_TOOL_LOADING_MODE = "lazy"
BUILTIN_TOOL_LOADING_MODE_MARKER = "builtinToolLoadingMode"
BUILTIN_KEYWORDS_MARKER = "builtinKeywordsSeeded"
BUILTIN_COMPLETION_KEY = "builtin_connector_apps_initialized"


@dataclass(frozen=True)
class BuiltinConnectorApp:
    slug: str
    name: str
    mcp_url: str
    keywords: tuple[str, ...]


BUILTIN_CONNECTOR_APPS: tuple[BuiltinConnectorApp, ...] = tuple(
    BuiltinConnectorApp(**{**definition, "keywords": tuple(definition["keywords"])})
    for definition in json.loads(
        files("shared").joinpath("data/builtin-connector-apps.json").read_text("utf-8")
    )
)


def mcp_endpoint_key(endpoint: str) -> str:
    """Compare endpoints without folding the case-sensitive path or query."""
    scheme, separator, rest = endpoint.partition("://")
    if not separator:
        return endpoint.rstrip("/")
    authority_end = next((i for i, char in enumerate(rest) if char in "/?#"), len(rest))
    authority, tail = rest[:authority_end], rest[authority_end:]
    path_end = next((i for i, char in enumerate(tail) if char in "?#"), len(tail))
    path, suffix = tail[:path_end].rstrip("/"), tail[path_end:]
    return f"{scheme.lower()}://{authority.lower()}{path}{suffix}"


_BUILTIN_ENDPOINTS = {
    app.slug: mcp_endpoint_key(app.mcp_url) for app in BUILTIN_CONNECTOR_APPS
}


def uses_builtin_connector_endpoint(app: ConnectorApp, slug: str) -> bool:
    return _BUILTIN_ENDPOINTS.get(slug) == mcp_endpoint_key(app.mcp_url)


def resolve_builtin_connector_slug(
    db: Session, slug: str, visible_apps: Sequence[ConnectorApp]
) -> str:
    """Choose the same published app as conversation authorization."""
    if slug not in _BUILTIN_ENDPOINTS or any(app.slug == slug for app in visible_apps):
        return slug
    alias = min(
        (
            app.slug
            for app in visible_apps
            if app.auth_type == "oauth2" and uses_builtin_connector_endpoint(app, slug)
        ),
        default=None,
    )
    if (
        alias
        and ConnectorAppService.get_app_by_slug(db, slug, include_inactive=True) is None
    ):
        return alias
    return slug


def _endpoint_taken(db: Session, mcp_url: str) -> bool:
    """Whether an enabled system app already points at this upstream.

    Only owner ``CONNECTOR_APP_USER_ID`` is published in the system catalog, so
    another owner's app at the same URL must not hide the built-in one.
    """
    normalized = mcp_endpoint_key(mcp_url)
    rows = (
        db.query(Kind)
        .filter(
            Kind.kind == CONNECTOR_APP_KIND,
            Kind.namespace == CONNECTOR_APP_NAMESPACE,
            Kind.user_id == CONNECTOR_APP_USER_ID,
            Kind.is_active,
        )
        .all()
    )
    return any(
        mcp_endpoint_key(str((row.json or {}).get("spec", {}).get("mcpUrl") or ""))
        == normalized
        for row in rows
    )


def _active_builtin_row(db: Session, slug: str) -> Kind | None:
    """Return the system-owned built-in app, never another owner's namesake."""
    return (
        db.query(Kind)
        .filter(
            Kind.kind == CONNECTOR_APP_KIND,
            Kind.namespace == CONNECTOR_APP_NAMESPACE,
            Kind.name == slug,
            Kind.user_id == CONNECTOR_APP_USER_ID,
            Kind.is_active,
        )
        .populate_existing()
        .with_for_update()
        .first()
    )


def _set_builtin_loading_mode(row: Kind, *, keywords: tuple[str, ...]) -> bool:
    """Apply the built-in lazy loading mode once, preserving later admin edits."""
    data = dict(row.json or {})
    spec = dict(data.get("spec") or {})
    changed = False
    if spec.get(BUILTIN_TOOL_LOADING_MODE_MARKER) != BUILTIN_TOOL_LOADING_MODE:
        spec["toolLoadingMode"] = BUILTIN_TOOL_LOADING_MODE
        spec[BUILTIN_TOOL_LOADING_MODE_MARKER] = BUILTIN_TOOL_LOADING_MODE
        changed = True
    if not spec.get(BUILTIN_KEYWORDS_MARKER):
        if not spec.get("keywords"):
            spec["keywords"] = list(keywords)
        spec[BUILTIN_KEYWORDS_MARKER] = True
        changed = True
    if not changed:
        return False
    data["spec"] = spec
    row.json = data
    flag_modified(row, "json")
    return True


def _seed_builtin_connector_apps(db: Session) -> tuple[list[str], list[str]]:
    """Stage the catalog changes in the bootstrap transaction."""
    created: list[str] = []
    updated: list[str] = []
    for definition in BUILTIN_CONNECTOR_APPS:
        existing = _active_builtin_row(db, definition.slug)
        if existing:
            if _set_builtin_loading_mode(existing, keywords=definition.keywords):
                updated.append(definition.slug)
            continue
        if _endpoint_taken(db, definition.mcp_url):
            logger.info(
                "[Connectors] Skipping built-in app %s: upstream already published",
                definition.slug,
            )
            continue
        app = ConnectorAppService.create_app(
            db,
            ConnectorAppWrite(
                slug=definition.slug,
                name=definition.name,
                description="",
                visibility="all",
                auth_type="oauth2",
                transport="streamable-http",
                mcp_url=definition.mcp_url,
                tool_loading_mode=BUILTIN_TOOL_LOADING_MODE,
                keywords=list(definition.keywords),
            ),
            # No human administrator exists at startup; 0 marks a bootstrap.
            SimpleNamespace(id=0),
            commit=False,
        )
        _set_builtin_loading_mode(app.row, keywords=definition.keywords)
        created.append(definition.slug)
    return created, updated


def ensure_builtin_connector_apps(db: Session) -> list[str]:
    """Publish once, atomically with the completion marker shared with Rust."""
    try:
        completion = (
            db.query(SystemConfig)
            .filter(SystemConfig.config_key == BUILTIN_COMPLETION_KEY)
            .populate_existing()
            .with_for_update()
            .first()
        )
        if completion and (completion.config_value or {}).get("completed") is True:
            return []
        created, updated = _seed_builtin_connector_apps(db)
        if completion is None:
            completion = SystemConfig(config_key=BUILTIN_COMPLETION_KEY, version=1)
        completion.config_value = {"completed": True}
        completion.updated_by = 0
        db.add(completion)
        db.commit()
    except Exception:
        db.rollback()
        raise
    if updated:
        logger.info(
            "[Connectors] Backfilled built-in apps to %s loading: %s",
            BUILTIN_TOOL_LOADING_MODE,
            updated,
        )
    if created:
        logger.info("[Connectors] Created built-in apps: %s", created)
    return created
