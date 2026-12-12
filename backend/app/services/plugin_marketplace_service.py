# SPDX-FileCopyrightText: 2026 Weibo, Inc.
#
# SPDX-License-Identifier: Apache-2.0

"""Marketplace catalog, immutable releases, submissions, and selective mirrors."""

from __future__ import annotations

import ast
import hashlib
import json
import logging
import re
import zipfile
from collections import OrderedDict
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta
from io import BytesIO
from typing import Any, Callable, Iterable

from fastapi import HTTPException
from packaging.version import Version
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.kind import Kind
from app.models.namespace import Namespace
from app.models.plugin_marketplace import (
    Plugin,
    PluginDeviceInstallation,
    PluginRelease,
    PluginSubmission,
    PluginUpstream,
    is_featured_rank,
    unset_datetime,
    unset_str,
)
from app.models.resource_member import MemberStatus, ResourceMember
from app.models.share_link import ResourceType
from app.models.user import User
from app.schemas.installed_plugin import (
    InstalledPlugin,
    InstalledPluginListResponse,
    PluginAccessResponse,
    PluginAccessTarget,
    PluginAccessUpdateRequest,
    PluginCopyResponse,
    PluginDeleteImpactResponse,
    PluginMarketplaceItem,
    PluginMarketplaceListResponse,
    PluginReleaseConfirmation,
    PluginReleaseItem,
    PluginReleaseListResponse,
    PluginSubmissionInitRequest,
    PluginSubmissionInitResponse,
    PluginSubmissionItem,
    PluginSubmissionListResponse,
    PluginUploadInfo,
    PluginUpstreamCreateRequest,
    PluginUpstreamItem,
    PluginUpstreamListResponse,
)
from app.services.marketplace_submission_upload import (
    build_marketplace_submission_upload_url,
)
from app.services.plugin_catalog_identity import ensure_catalog_plugin
from app.services.plugin_device_identity import (
    plugin_device_rows,
)
from app.services.plugin_installation_views import (
    device_has_materialized_release,
    device_installation_item,
    enrich_plugin_installations,
)
from app.services.plugin_kind_revision import replace_installed_kind
from app.services.plugin_marketplace_identity import (
    ENTERPRISE_CATALOG_NAMESPACE,
    OFFICIAL_CATALOG_NAMESPACE,
    catalog_namespace_for_visibility,
    installed_plugin_kind_name,
    marketplace_name_for_visibility,
    personal_catalog_namespace,
)
from app.services.plugin_package_parser import plugin_package_parser
from app.services.plugin_package_scanner import (
    PluginPackageScanError,
    scan_plugin_package,
)
from app.services.plugin_package_storage import (
    PluginPackageStorage,
    PluginPackageStorageError,
    plugin_package_storage,
)
from app.services.plugin_release_components import components_with_manifest_account_auth
from app.services.plugin_release_notification_service import (
    notify_plugin_release_available,
)
from app.services.plugin_upstream_adapter import (
    AdaptedUpstreamPackage,
    adapt_upstream_package,
)
from app.services.plugin_upstream_fetch import (
    UpstreamFetchError,
    fetch_upstream_package,
    validate_upstream_url,
)
from app.services.plugin_write_coordination import (
    acquire_plugin_write_lock,
    acquire_plugin_write_locks,
)
from shared.telemetry.decorators import trace_sync

SEMVER_PATTERN = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$"
)
SLUG_PATTERN = re.compile(r"^[a-z0-9](?:[a-z0-9._-]{0,98}[a-z0-9])?$")
MAX_RESOLVED_INTERFACE_CACHE_ENTRIES = 128
logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class PublishedRelease:
    """Result of publishing one immutable package."""

    release: PluginRelease
    created: bool


@dataclass(frozen=True)
class _UserPluginAccessContext:
    """Preloaded namespace membership used by marketplace list access checks."""

    namespace_ids: set[str]
    namespace_names: list[str]
    namespace_names_by_id: dict[str, str]


class PluginMarketplaceService:
    """Own the cloud marketplace while leaving runtime installation to Codex."""

    def __init__(
        self,
        release_notifier: Callable[[Session, int], int] | None = None,
    ) -> None:
        self._resolved_interface_cache: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._release_notifier = release_notifier

    def _notify_release_available(self, db: Session, release_id: int) -> None:
        if not self._release_notifier:
            return
        try:
            self._release_notifier(db, release_id)
        except Exception:
            logger.exception(
                "Plugin release notification failed after publication: release_id=%s",
                release_id,
            )

    def reconcile_stale_installed_catalog_refs(
        self, db: Session, *, user_id: int, plugin_id: int | None = None
    ) -> int:
        """Repair InstalledPlugin kinds whose catalog IDs drifted after a DB reimport.

        Matches by marketplace pluginKey/name, remaps pluginId/releaseId to the
        current published catalog, detaches orphaned cloud refs that no longer
        exist, and deactivates duplicate installs for the same pluginKey.
        """
        rows = (
            db.query(Kind)
            .filter(
                Kind.user_id == user_id,
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.is_active.is_(True),
            )
            .order_by(Kind.id.asc())
            .all()
        )
        if not rows:
            return 0

        rows = self._catalog_repair_candidates(db, user_id, rows, plugin_id)
        rows = self._catalog_repair_work(db, user_id, rows)
        acquire_plugin_write_locks(db, ((user_id, row.id) for row in rows))

        changed = 0
        by_key: dict[tuple[str, str], list[Kind]] = {}
        for row in rows:
            if not row.is_active:
                continue
            identity = self._catalog_repair_identity(db, user_id, row)
            if identity is None:
                continue
            by_key.setdefault(identity, []).append(row)

        # Drop duplicates before remapping so device-install resets are not deleted
        # out from under the SQLAlchemy session.
        keepers: list[Kind] = []
        for group in by_key.values():
            keeper = max(
                group, key=lambda item: self._installed_kind_catalog_score(db, item)
            )
            keepers.append(keeper)
            for row in group:
                if row.id == keeper.id:
                    continue
                if self._deactivate_duplicate_installed_kind(db, row):
                    changed += 1

        for row in keepers:
            payload = row.json if isinstance(row.json, dict) else {}
            spec = payload.get("spec") if isinstance(payload.get("spec"), dict) else {}
            source = spec.get("source") if isinstance(spec.get("source"), dict) else {}
            plugin_key = str(source.get("pluginKey") or "").strip()
            if not plugin_key:
                continue
            if self._reconcile_installed_kind_catalog_ref(
                db, row=row, user_id=user_id, plugin_key=plugin_key
            ):
                changed += 1

        if changed:
            db.commit()
        return changed

    def _catalog_repair_identity(
        self,
        db: Session,
        user_id: int,
        row: Kind,
    ) -> tuple[str, str] | None:
        payload = row.json if isinstance(row.json, dict) else {}
        spec = payload.get("spec") if isinstance(payload.get("spec"), dict) else {}
        source = spec.get("source") if isinstance(spec.get("source"), dict) else {}
        key = str(source.get("pluginKey") or "").strip()
        if not key:
            return None
        matched = self._matching_published_plugin(
            db,
            user_id=user_id,
            plugin_key=key,
            plugin_id=spec.get("pluginId"),
            marketplace=str(source.get("marketplace") or ""),
        )
        return (
            ("plugin", str(matched.id))
            if matched
            else (str(source.get("marketplace") or "").lower(), key.lower())
        )

    def _catalog_repair_work(
        self,
        db: Session,
        user_id: int,
        rows: list[Kind],
    ) -> list[Kind]:
        """Healthy catalog reads must not acquire any installation write lease."""
        groups: dict[tuple[str, str], list[Kind]] = {}
        for row in rows:
            identity = self._catalog_repair_identity(db, user_id, row)
            if identity is not None:
                groups.setdefault(identity, []).append(row)
        selected = []
        for group in groups.values():
            if len(group) > 1:
                selected.extend(group)
                continue
            row = group[0]
            source = row.json["spec"]["source"]
            if self._reconcile_installed_kind_catalog_ref(
                db,
                row=row,
                user_id=user_id,
                plugin_key=str(source["pluginKey"]).strip(),
                dry_run=True,
            ):
                selected.append(row)
        return selected

    def _catalog_repair_candidates(
        self,
        db: Session,
        user_id: int,
        rows: list[Kind],
        plugin_id: int | None,
    ) -> list[Kind]:
        target = db.get(Plugin, plugin_id) if plugin_id is not None else None
        if plugin_id is not None and target is None:
            return []
        keys = {target.name.lower(), (target.slug or "").lower()} if target else None
        selected = []
        for row in rows:
            payload = row.json if isinstance(row.json, dict) else {}
            spec = payload.get("spec") if isinstance(payload.get("spec"), dict) else {}
            source = spec.get("source") if isinstance(spec.get("source"), dict) else {}
            if (
                source.get("type") != "marketplace"
                or source.get("providerKey") == "wegent-marketplace"
            ):
                continue
            key = str(source.get("pluginKey") or "").strip()
            if keys is not None:
                if key.lower() not in keys:
                    continue
                matched = self._matching_published_plugin(
                    db,
                    user_id=user_id,
                    plugin_key=key,
                    plugin_id=spec.get("pluginId"),
                    marketplace=str(source.get("marketplace") or ""),
                )
                if matched is None or matched.id != plugin_id:
                    continue
            selected.append(row)
        return selected

    def enrich_installed_list(
        self,
        db: Session,
        response: InstalledPluginListResponse,
        *,
        device_id: str | None = None,
    ) -> InstalledPluginListResponse:
        return enrich_plugin_installations(db, response, device_id=device_id)

    def list_plugins(
        self,
        db: Session,
        *,
        user_id: int | None,
        query: str | None = None,
        source: str | None = None,
        listing_type: str | None = None,
        device_id: str | None = None,
    ) -> PluginMarketplaceListResponse:
        rows = (
            db.query(Plugin)
            .filter(
                Plugin.status == "published",
                Plugin.latest_release_id != 0,
                Plugin.visibility.in_(["personal", "workspace", "public"]),
            )
            .order_by(
                Plugin.featured_rank == 0,
                Plugin.featured_rank.desc(),
                Plugin.id.desc(),
            )
            .all()
        )
        normalized_query = (query or "").strip().lower()
        installed_by_plugin_id = (
            self._load_installed_kinds_by_plugin_id(db, user_id=user_id)
            if user_id is not None
            else {}
        )
        release_ids = [
            plugin.latest_release_id for plugin in rows if plugin.latest_release_id
        ]
        releases_by_id = (
            {
                release.id: release
                for release in db.query(PluginRelease)
                .filter(
                    PluginRelease.id.in_(release_ids),
                    PluginRelease.status == "ready",
                    PluginRelease.scan_status == "passed",
                )
                .all()
            }
            if release_ids
            else {}
        )
        owner_ids = {plugin.owner_user_id for plugin in rows if plugin.owner_user_id}
        owners_by_id = (
            {
                owner.id: owner
                for owner in db.query(User).filter(User.id.in_(owner_ids)).all()
            }
            if owner_ids
            else {}
        )
        plugin_ids = [plugin.id for plugin in rows]
        grants_by_plugin_id = self._load_grants_by_plugin_ids(db, plugin_ids)
        access_context = self._load_user_plugin_access_context(
            db,
            user_id=user_id,
            grants_by_plugin_id=grants_by_plugin_id,
        )
        selected = []
        for plugin in rows:
            if not self._can_access_plugin(
                db,
                plugin=plugin,
                user_id=user_id,
                grants=grants_by_plugin_id.get(plugin.id, []),
                access_context=access_context,
            ):
                continue
            if listing_type and plugin.listing_type != listing_type:
                continue
            if source and not self._matches_source(plugin, source):
                continue
            if normalized_query and normalized_query not in self._search_text(plugin):
                continue
            release = releases_by_id.get(plugin.latest_release_id)
            if not release:
                continue
            selected.append((plugin, release, installed_by_plugin_id.get(plugin.id)))

        installed_kind_ids = [installed.id for _, _, installed in selected if installed]
        device_rows_by_kind_id: dict[int, PluginDeviceInstallation] = {}
        if device_id and installed_kind_ids and user_id is not None:
            device_rows_by_kind_id = plugin_device_rows(
                db, user_id, device_id, installed_ids=installed_kind_ids
            )

        items: list[PluginMarketplaceItem] = []
        for plugin, release, installed in selected:
            items.append(
                self._to_marketplace_item(
                    db,
                    plugin,
                    release,
                    user_id=user_id,
                    device_id=device_id,
                    installed=installed,
                    installed_preloaded=True,
                    owner=(
                        owners_by_id.get(plugin.owner_user_id)
                        if plugin.owner_user_id
                        else None
                    ),
                    grants=grants_by_plugin_id.get(plugin.id, []),
                    device_row=(
                        device_rows_by_kind_id.get(installed.id) if installed else None
                    ),
                    resolve_package_assets=False,
                )
            )
        return PluginMarketplaceListResponse(items=items)

    def get_plugin(
        self,
        db: Session,
        *,
        plugin_id: int,
        user_id: int,
        device_id: str | None = None,
    ) -> PluginMarketplaceItem:
        plugin = self._published_plugin(db, plugin_id, user_id=user_id)
        release = self._latest_release(db, plugin)
        if not release:
            raise HTTPException(status_code=404, detail="Plugin release not found")
        return self._to_marketplace_item(
            db,
            plugin,
            release,
            user_id=user_id,
            device_id=device_id,
        )

    def list_releases(
        self, db: Session, *, plugin_id: int, user_id: int
    ) -> PluginReleaseListResponse:
        self._published_plugin(db, plugin_id, user_id=user_id)
        rows = (
            db.query(PluginRelease)
            .filter(
                PluginRelease.plugin_id == plugin_id,
                PluginRelease.status == "ready",
                PluginRelease.scan_status == "passed",
            )
            .order_by(PluginRelease.published_at.desc(), PluginRelease.id.desc())
            .all()
        )
        return PluginReleaseListResponse(
            items=[self._release_item(row) for row in rows]
        )

    def install(
        self,
        db: Session,
        *,
        user_id: int,
        plugin_id: int,
        release_id: int | None = None,
        commit: bool = True,
        restore_deleted: bool = False,
        confirmed_release: PluginReleaseConfirmation | None = None,
    ) -> InstalledPlugin:
        if commit:
            if restore_deleted:
                # Repair may retain leases after a no-op or release all locks on commit.
                # Fence it here, then reacquire the catalog below before installation.
                self.lock_private_plugin_for_install(db, user_id, plugin_id)
            self.reconcile_stale_installed_catalog_refs(
                db, user_id=user_id, plugin_id=plugin_id
            )
        # Catalog repair may have committed its own transaction.
        from app.services.plugin_write_identity import acquire_installation_write_lock

        plugin = (
            self.lock_private_plugin_for_install(db, user_id, plugin_id)
            if restore_deleted
            else db.get(Plugin, plugin_id)
        )
        if plugin is None:
            raise HTTPException(404, "Marketplace plugin not found")
        kind_name = self._kind_name(plugin.catalog_namespace, plugin.slug)
        existing = acquire_installation_write_lock(
            db,
            user_id,
            creation_name=kind_name,
            find_existing=lambda: self._find_installation_for_plugin(
                db, user_id=user_id, plugin=plugin
            ),
        )
        reclaimed_keys = (
            self._restore_private_plugin_for_install(db, plugin)
            if restore_deleted
            else []
        )
        plugin = self._published_plugin(db, plugin_id, user_id=user_id)
        if release_id is not None:
            if existing and (
                existing.is_active
                or plugin.visibility != "personal"
                or plugin.owner_user_id != user_id
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Use PUT /plugins/installed/{id} to upgrade an installed plugin",
                )
            if release_id != plugin.latest_release_id:
                raise HTTPException(
                    status_code=400,
                    detail="New installs must use the latest marketplace release",
                )
        release = self._installable_release(db, plugin, release_id)
        confirmation = self._verify_release_confirmation(
            release, confirmed_release, existing
        )
        installed = existing
        payload = (
            self._installed_release_payload(installed, plugin=plugin, release=release)
            if installed
            and (
                installed.is_active
                or (installed.json.get("spec", {}).get("sourcePayload") or {}).get(
                    "builtinCloud"
                )
                is True
            )
            else self._installed_payload(plugin, release)
        )
        if confirmation is not None:
            payload["spec"]["updatePolicy"] = "manual"
            payload["spec"]["sourcePayload"]["confirmedRelease"] = confirmation
        if installed:
            replace_installed_kind(db, installed, payload, is_active=True)
        else:
            installed = Kind(
                user_id=user_id,
                kind="InstalledPlugin",
                name=kind_name,
                namespace="default",
                json=payload,
                is_active=True,
            )
            db.add(installed)
        if commit:
            db.commit()
            for key in reclaimed_keys:
                self._delete_submission_object_best_effort(key)
        else:
            db.flush()
        db.refresh(installed)
        return self._kind_to_installed(installed)

    def lock_private_plugin_for_install(
        self, db: Session, user_id: int, plugin_id: int
    ) -> Plugin:
        """Acquire the catalog row before any installation lease on restore."""
        plugin = self._lock_plugin(db, plugin_id)
        if (
            not plugin
            or plugin.owner_user_id != user_id
            or plugin.visibility != "personal"
        ):
            raise HTTPException(404, "Owned private plugin not found")
        return plugin

    def _restore_private_plugin_for_install(
        self, db: Session, plugin: Plugin
    ) -> list[str]:
        if plugin.status not in {"deleted", "published"}:
            raise HTTPException(404, "Owned private plugin not found")
        if plugin.status == "published":
            return []
        self._installable_release(db, plugin, None)
        reclaimed_keys = self._require_private_first_install(db, plugin)
        plugin.status = "published"
        plugin.allow_copy = False
        plugin.updated_at = datetime.now()
        return reclaimed_keys

    def update_release(
        self,
        db: Session,
        *,
        user_id: int,
        installed_id: int,
        release_id: int,
        expected_current_release_id: int | None = None,
        commit: bool = True,
        confirmed_release: PluginReleaseConfirmation | None = None,
    ) -> InstalledPlugin:
        acquire_plugin_write_lock(db, user_id, installed_id=installed_id)
        installed = self._owned_install(db, user_id=user_id, installed_id=installed_id)
        spec = installed.json.get("spec", {})
        plugin_id = spec.get("pluginId")
        if not isinstance(plugin_id, int):
            raise HTTPException(
                status_code=409, detail="Legacy plugin cannot use release update"
            )
        plugin = self._published_plugin(db, plugin_id, user_id=user_id)
        if expected_current_release_id is not None and (
            spec.get("releaseId") != expected_current_release_id
            or release_id != plugin.latest_release_id
        ):
            raise HTTPException(409, "PLUGIN_UPDATE_RELEASE_CHANGED")
        release = self._installable_release(db, plugin, release_id)
        confirmation = self._verify_release_confirmation(
            release, confirmed_release, installed
        )
        payload = self._installed_release_payload(
            installed, plugin=plugin, release=release
        )
        if confirmation is not None:
            payload["spec"]["updatePolicy"] = "manual"
            payload["spec"]["sourcePayload"]["confirmedRelease"] = confirmation
        replace_installed_kind(db, installed, payload)
        if commit:
            db.commit()
        else:
            db.flush()
        db.refresh(installed)
        return self._kind_to_installed(installed)

    def _installed_release_payload(
        self,
        installed: Kind,
        *,
        plugin: Plugin,
        release: PluginRelease,
    ) -> dict:
        spec = installed.json.get("spec", {})
        enabled = bool(spec.get("enabled", True))
        component_states = spec.get("componentStates") or {}
        update_policy = spec.get("updatePolicy")
        if update_policy not in {"manual", "auto"}:
            update_policy = "auto"
        payload = self._installed_payload(plugin, release)
        payload["spec"]["enabled"] = enabled
        payload["spec"]["componentStates"] = component_states
        payload["spec"]["updatePolicy"] = update_policy
        if (spec.get("sourcePayload") or {}).get("builtinCloud") is True:
            payload["spec"]["sourcePayload"]["builtinCloud"] = True
        return payload

    def release_package_for_install(
        self,
        db: Session,
        *,
        user_id: int,
        installed_id: int,
        expected_release_id: int | None = None,
    ) -> tuple[bytes, str]:
        installed = self._owned_install(db, user_id=user_id, installed_id=installed_id)
        release_id = installed.json.get("spec", {}).get("releaseId")
        if expected_release_id is not None and release_id != expected_release_id:
            raise HTTPException(status_code=409, detail="RELEASE_CHANGED")
        if not isinstance(release_id, int):
            raise HTTPException(status_code=404, detail="Plugin release not found")
        release = db.get(PluginRelease, release_id)
        if not release or release.status != "ready" or release.scan_status != "passed":
            raise HTTPException(status_code=404, detail="Plugin release not available")
        package = plugin_package_storage.get(release.storage_key)
        actual = hashlib.sha256(package).hexdigest()
        if actual != release.sha256:
            raise HTTPException(
                status_code=409, detail="Plugin package checksum mismatch"
            )
        plugin = db.get(Plugin, release.plugin_id)
        filename = f"{plugin.slug if plugin else 'plugin'}-{release.version}.zip"
        return package, filename

    def publish_official_release(
        self,
        db: Session,
        *,
        slug: str,
        package: bytes,
        listing_type: str = "plugin",
        visibility: str = "workspace",
        featured_rank: int | None = None,
        created_by_user_id: int | None = None,
        provenance: dict[str, Any] | None = None,
    ) -> PublishedRelease:
        """Publish a WeWork-owned official release."""
        return self.publish_catalog_release(
            db,
            catalog_namespace=catalog_namespace_for_visibility(visibility),
            slug=slug,
            package=package,
            listing_type=listing_type,
            visibility=visibility,
            featured_rank=featured_rank,
            created_by_user_id=created_by_user_id,
            provenance={"kind": "official", **(provenance or {})},
        )

    def publish_personal_release(
        self,
        db: Session,
        *,
        plugin_id: int,
        owner_user_id: int,
        package: bytes,
        storage: PluginPackageStorage | None = None,
        created_by_user_id: int | None = None,
        provenance: dict[str, Any] | None = None,
        defer_commit: bool = False,
    ) -> PublishedRelease:
        """Publish an owner-controlled personal release through the shared core."""
        plugin = (
            db.query(Plugin).filter(Plugin.id == plugin_id).with_for_update().first()
        )
        if not plugin or plugin.owner_user_id != owner_user_id:
            raise HTTPException(status_code=404, detail="Personal plugin not found")
        if (
            plugin.catalog_namespace != personal_catalog_namespace(owner_user_id)
            or plugin.visibility != "personal"
            or plugin.status == "deleted"
        ):
            raise HTTPException(
                status_code=409, detail="Source plugin is not a personal plugin"
            )
        parsed, security_report = self._analyze_package(package)
        self._validate_personal_manifest_name(plugin, parsed)
        try:
            result = self._publish_release(
                db,
                plugin=plugin,
                package=package,
                parsed=parsed,
                security_report=security_report,
                storage=storage,
                created_by_user_id=created_by_user_id or owner_user_id,
                provenance={"kind": "personal", **(provenance or {})},
                defer_commit=defer_commit,
            )
        except Exception:
            db.rollback()
            raise
        if not result.created and not defer_commit:
            try:
                db.commit()
            except Exception:
                db.rollback()
                raise
            db.refresh(result.release)
        if result.created and not defer_commit:
            self._notify_release_available(db, result.release.id)
        return result

    def publish_catalog_release(
        self,
        db: Session,
        *,
        catalog_namespace: str,
        slug: str,
        package: bytes,
        listing_type: str = "plugin",
        visibility: str = "workspace",
        featured_rank: int | None = None,
        created_by_user_id: int | None = None,
        origin_plugin_id: int = 0,
        publication_revision_id: int = 0,
        source_commit_sha: str = "",
        provenance: dict[str, Any] | None = None,
        defer_commit: bool = False,
    ) -> PublishedRelease:
        """Publish one system-owned catalog release through the shared core."""
        self._validate_slug(slug)
        if listing_type not in {"plugin", "skill"}:
            raise HTTPException(status_code=422, detail="Invalid plugin listing type")
        if visibility not in {"workspace", "public"}:
            raise HTTPException(status_code=422, detail="Invalid plugin visibility")
        if catalog_namespace != catalog_namespace_for_visibility(visibility):
            raise HTTPException(
                status_code=422,
                detail="Catalog namespace does not match plugin visibility",
            )
        parsed, security_report = self._analyze_package(package)
        self.validate_official_slug(slug, parsed.name)
        plugin = ensure_catalog_plugin(
            db,
            {
                "catalog_namespace": catalog_namespace,
                "slug": slug,
                "name": parsed.name,
                "display_name": parsed.displayName,
                "listing_type": listing_type,
                "source_type": "native",
                "source_provider": "wework",
                "owner_user_id": 0,
                "origin_plugin_id": origin_plugin_id,
                "keywords_json": [],
                "interface_json": {},
                "visibility": visibility,
                "status": "draft",
            },
        )
        if (
            plugin.source_type != "native"
            or plugin.source_provider != "wework"
            or plugin.owner_user_id != 0
        ):
            raise HTTPException(
                status_code=409,
                detail="Plugin slug is owned by a different publisher",
            )
        if plugin.listing_type != listing_type:
            raise HTTPException(
                status_code=409, detail="Plugin listing type cannot be changed"
            )
        if catalog_namespace == ENTERPRISE_CATALOG_NAMESPACE:
            self._validate_enterprise_origin(
                plugin, requested_origin_plugin_id=origin_plugin_id
            )
        current_release = (
            db.get(PluginRelease, plugin.latest_release_id)
            if plugin.latest_release_id
            else None
        )
        if current_release:
            self.validate_official_version_order(
                parsed.version, current_release.version
            )
        plugin.visibility = visibility
        if featured_rank is not None:
            plugin.featured_rank = featured_rank
        try:
            result = self._publish_release(
                db,
                plugin=plugin,
                package=package,
                parsed=parsed,
                security_report=security_report,
                created_by_user_id=created_by_user_id or 0,
                publication_revision_id=publication_revision_id,
                source_commit_sha=source_commit_sha,
                provenance=provenance,
                defer_commit=defer_commit,
            )
        except Exception:
            db.rollback()
            raise
        if not result.created and not defer_commit:
            try:
                db.commit()
            except Exception:
                db.rollback()
                raise
            db.refresh(result.release)
        if result.created and not defer_commit:
            self._notify_release_available(db, result.release.id)
        return result

    def notify_catalog_release(self, db: Session, release_id: int) -> None:
        """Notify installations after a deferred catalog transaction commits."""
        self._notify_release_available(db, release_id)

    def _validate_enterprise_origin(
        self, plugin: Plugin, *, requested_origin_plugin_id: int
    ) -> None:
        """Prevent one enterprise slug from crossing personal-source lineages."""
        current_origin = plugin.origin_plugin_id or 0
        if requested_origin_plugin_id:
            if not current_origin:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "ENTERPRISE_PLUGIN_ORIGIN_UNBOUND",
                        "message": (
                            "Legacy enterprise plugin has no personal origin; "
                            "bind it explicitly before publication"
                        ),
                    },
                )
            if current_origin != requested_origin_plugin_id:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "ENTERPRISE_PLUGIN_ORIGIN_MISMATCH",
                        "originPersonalPluginId": current_origin,
                    },
                )
            return
        if current_origin:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "ENTERPRISE_PLUGIN_REQUIRES_PUBLICATION_REQUEST",
                    "originPersonalPluginId": current_origin,
                },
            )

    @staticmethod
    def _can_start_private_first_install(plugin: Plugin) -> bool:
        return plugin.visibility == "personal" and (
            plugin.status == "deleted"
            or (
                plugin.status not in {"published", "unpublished"}
                and not plugin.latest_release_id
            )
        )

    def _require_private_first_install(self, db: Session, plugin: Plugin) -> list[str]:
        """Check first private publication while holding the catalog row lock."""
        if self._can_start_private_first_install(plugin) and not self._plugin_grants(
            db, plugin.id, for_update=True
        ):
            processing = (
                db.query(PluginRelease)
                .filter(
                    PluginRelease.plugin_id == plugin.id,
                    PluginRelease.status == "processing",
                )
                .populate_existing()
                .all()
            )
            reclaimed_keys = []
            for release in processing:
                if not (release.scan_report_json or {}).get("pendingAccess"):
                    continue
                reclaimed, storage_key = self._discard_reclaimable_submission_release(
                    db, release=release, lock_submission=True
                )
                if not reclaimed:
                    break
                if storage_key:
                    reclaimed_keys.append(storage_key)
            else:
                return reclaimed_keys
        raise self._private_first_install_conflict()

    @staticmethod
    def _private_first_install_conflict() -> HTTPException:
        return HTTPException(
            status_code=409,
            detail={
                "code": "PRIVATE_FIRST_INSTALL_CONFLICT",
                "message": "This plugin already has a release or sharing in progress",
            },
        )

    def init_submission(
        self,
        db: Session,
        *,
        user_id: int,
        request: PluginSubmissionInitRequest,
        task_binding: tuple[int, int] | None = None,
    ) -> PluginSubmissionInitResponse:
        self._validate_slug(request.slug)
        self._validate_version(request.version)
        if not re.fullmatch(r"[0-9a-fA-F]{64}", request.sha256):
            raise HTTPException(status_code=422, detail="sha256 must be hexadecimal")
        if request.purpose != "restricted_share" or request.visibility not in {
            None,
            "personal",
        }:
            raise HTTPException(
                status_code=422,
                detail=(
                    "Legacy submissions only support restricted personal sharing; "
                    "use publication requests for enterprise publication"
                ),
            )
        visibility = "personal"
        if request.privateFirstInstall and (request.targets or request.allowCopy):
            raise HTTPException(
                status_code=422, detail="First private install cannot grant access"
            )
        catalog_namespace = catalog_namespace_for_visibility(
            visibility, owner_user_id=user_id
        )
        pending_access = None
        if request.targets or request.allowCopy:
            # Validate recipients up front so publish fails before package upload.
            validated_targets = self._validated_access_targets(
                db,
                owner_user_id=user_id,
                targets=list(request.targets),
            )
            pending_access = {
                "targets": [target.model_dump() for target in validated_targets],
                "allowCopy": bool(request.allowCopy and validated_targets),
            }
        reclaimed_storage_key: str | None = None
        try:
            plugin = ensure_catalog_plugin(
                db,
                {
                    "catalog_namespace": catalog_namespace,
                    "slug": request.slug,
                    "name": request.slug,
                    "display_name": request.displayName.strip() or request.slug,
                    "listing_type": request.listingType,
                    "source_type": "submission",
                    "source_provider": "user",
                    "owner_user_id": user_id,
                    "keywords_json": [],
                    "interface_json": {},
                    "visibility": visibility,
                    "status": "draft",
                },
            )
            if plugin.owner_user_id != user_id:
                raise HTTPException(
                    status_code=409, detail="Plugin slug is already owned"
                )
            if (
                request.privateFirstInstall
                and not self._can_start_private_first_install(plugin)
            ):
                raise self._private_first_install_conflict()
            # Resolve a reinstall before validating a new publication's metadata.
            if (
                request.privateFirstInstall
                and request.restoreDeleted
                and plugin.status == "deleted"
                and plugin.latest_release_id
            ):
                latest = self._installable_release(db, plugin, None)
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "PRIVATE_PLUGIN_REINSTALL_REQUIRED",
                        "message": "Reinstall the existing verified private release",
                        "pluginId": plugin.id,
                        "releaseId": latest.id,
                    },
                )
            if plugin.listing_type != request.listingType:
                raise HTTPException(
                    status_code=409, detail="Plugin listing type cannot be changed"
                )
            if plugin.status == "published" and plugin.visibility != "personal":
                raise HTTPException(
                    status_code=409,
                    detail=(
                        "Published marketplace plugins cannot become personal shares"
                    ),
                )
            else:
                plugin.visibility = "personal"
            duplicate = (
                db.query(PluginRelease)
                .filter(
                    PluginRelease.plugin_id == plugin.id,
                    PluginRelease.version == request.version,
                )
                .with_for_update()
                .first()
            )
            if duplicate:
                reclaimed, reclaimed_storage_key = (
                    self._discard_reclaimable_submission_release(
                        db,
                        release=duplicate,
                    )
                )
                if not reclaimed:
                    if request.privateFirstInstall and duplicate.status != "ready":
                        raise self._private_first_install_conflict()
                    raise HTTPException(
                        status_code=409, detail="Plugin version already exists"
                    )
            release = PluginRelease(
                plugin_id=plugin.id,
                version=request.version,
                release_notes=request.releaseNotes or "",
                manifest_json={},
                interface_json={},
                storage_key="pending",
                sha256=request.sha256.lower(),
                size_bytes=request.sizeBytes,
                status="processing",
                scan_status="pending",
                scan_report_json={
                    "filename": request.filename,
                    "requestedVisibility": visibility,
                    **({"pendingAccess": pending_access} if pending_access else {}),
                    **(
                        {"privateFirstInstall": True}
                        if request.privateFirstInstall
                        else {}
                    ),
                    **(
                        {
                            "taskBinding": {
                                "taskId": task_binding[0],
                                "subtaskId": task_binding[1],
                            }
                        }
                        if task_binding
                        else {}
                    ),
                },
                created_by_user_id=user_id,
            )
            db.add(release)
            db.flush()
            release.storage_key = self._staging_storage_key(release.id, release.sha256)
            submission = PluginSubmission(
                plugin_id=plugin.id,
                release_id=release.id,
                submitter_user_id=user_id,
                purpose="restricted_share",
                status="uploading",
            )
            db.add(submission)
            db.flush()
            upload_url, expires_at = build_marketplace_submission_upload_url(
                kind="plugin",
                submission_id=submission.id,
                user_id=user_id,
            )
            db.commit()
        except Exception:
            db.rollback()
            raise
        self._delete_submission_object_best_effort(reclaimed_storage_key)
        return PluginSubmissionInitResponse(
            submissionId=submission.id,
            pluginId=plugin.id,
            releaseId=release.id,
            uploadUrl=upload_url,
            expiresAt=expires_at,
            privateFirstInstall=True if request.privateFirstInstall else None,
        )

    def _discard_reclaimable_submission_release(
        self,
        db: Session,
        *,
        release: PluginRelease,
        lock_submission: bool = False,
    ) -> tuple[bool, str | None]:
        query = db.query(PluginSubmission).filter(
            PluginSubmission.release_id == release.id
        )
        if lock_submission:
            query = query.with_for_update().populate_existing()
        submission = query.first()
        if not submission:
            return False, None
        timeout_seconds = (
            settings.PLUGIN_SUBMISSION_SCAN_TIMEOUT_SECONDS
            if submission.status == "scanning"
            else settings.PLUGIN_PACKAGE_URL_EXPIRES_SECONDS
        )
        expired_at = submission.submitted_at + timedelta(seconds=timeout_seconds)
        expired = submission.status in {"uploading", "scanning"} and (
            datetime.now() >= expired_at
        )
        terminal = submission.status in {"rejected", "cancelled"}
        if not expired and not terminal:
            return False, None
        storage_key = release.storage_key
        db.delete(submission)
        db.delete(release)
        db.flush()
        return True, storage_key if storage_key != "pending" else None

    def _delete_submission_object_best_effort(self, storage_key: str | None) -> None:
        if not storage_key:
            return
        try:
            plugin_package_storage.delete(storage_key)
        except Exception:
            logger.warning(
                "Failed to delete plugin submission object: key=%s",
                storage_key,
                exc_info=True,
            )

    def cancel_submission(
        self,
        db: Session,
        *,
        user_id: int,
        submission_id: int,
    ) -> PluginSubmissionItem:
        submission = self._owned_submission(db, user_id, submission_id, for_update=True)
        if submission.status != "uploading":
            raise HTTPException(
                status_code=409, detail="Submission cannot be cancelled"
            )
        release = db.get(PluginRelease, submission.release_id)
        submission.status = "cancelled"
        submission.reviewed_at = datetime.now()
        if release:
            release.status = "rejected"
            release.scan_status = "failed"
            release.scan_report_json = {"error": "Submission cancelled"}
        storage_key = release.storage_key if release else None
        try:
            db.commit()
        except Exception:
            db.rollback()
            raise
        self._delete_submission_object_best_effort(
            storage_key if storage_key != "pending" else None
        )
        db.refresh(submission)
        return self._submission_item(submission)

    def ensure_submission_task_binding(
        self,
        db: Session,
        *,
        user_id: int,
        submission_id: int,
        task_id: int,
        subtask_id: int,
    ) -> None:
        """Ensure a task token only operates on its own submission."""
        submission = self._owned_submission(db, user_id, submission_id)
        release = db.get(PluginRelease, submission.release_id)
        report = release.scan_report_json if release else {}
        binding = report.get("taskBinding") if isinstance(report, dict) else None
        if not isinstance(binding, dict) or binding != {
            "taskId": task_id,
            "subtaskId": subtask_id,
        }:
            raise HTTPException(status_code=404, detail="Submission not found")

    def upload_submission_package(
        self,
        db: Session,
        *,
        user_id: int,
        submission_id: int,
        package: bytes,
    ) -> None:
        submission = self._owned_submission(db, user_id, submission_id, for_update=True)
        try:
            if submission.status != "uploading":
                raise HTTPException(
                    status_code=409, detail="Submission is not uploading"
                )
            release = db.get(PluginRelease, submission.release_id)
            if not release:
                raise HTTPException(
                    status_code=404, detail="Submission release not found"
                )
            self._validate_uploaded_package(release, package)
            plugin_package_storage.put(release.storage_key, package)
            db.commit()
        except Exception:
            db.rollback()
            raise

    def _requested_visibility_for_release(
        self, release: PluginRelease, *, fallback: str
    ) -> str:
        report = release.scan_report_json or {}
        requested = report.get("requestedVisibility")
        if requested in {"personal", "workspace", "public"}:
            return requested
        return fallback

    def complete_submission(
        self, db: Session, *, user_id: int, submission_id: int
    ) -> PluginSubmissionItem:
        submission = self._owned_submission(db, user_id, submission_id, for_update=True)
        if submission.status not in {"uploading", "scanning"}:
            raise HTTPException(status_code=409, detail="Submission is not uploading")
        if submission.status == "uploading":
            submission.status = "scanning"
        plugin_id = submission.plugin_id
        release_id = submission.release_id
        db.commit()

        plugin = self._lock_plugin(db, plugin_id)
        submission = self._owned_submission(db, user_id, submission_id, for_update=True)
        if submission.status == "approved":
            return self._submission_item(submission)
        if submission.status != "scanning":
            raise HTTPException(status_code=409, detail="Submission is not scanning")
        release = db.get(PluginRelease, release_id)
        if not release or not plugin:
            raise HTTPException(
                status_code=404, detail="Submission resources not found"
            )
        staging_key = release.storage_key
        final_key: str | None = None
        final_object_created = False
        reclaimed_shares: list[str] = []
        try:
            private_first_install = (release.scan_report_json or {}).get(
                "privateFirstInstall"
            )
            if private_first_install:
                reclaimed_shares = self._require_private_first_install(db, plugin)
            package = plugin_package_storage.get(release.storage_key)
            self._validate_uploaded_package(release, package)
            parsed, security_report = self._analyze_package(package)
            self._validate_personal_manifest_name(plugin, parsed)
            if parsed.version != release.version:
                raise HTTPException(
                    status_code=422,
                    detail="Manifest version does not match submitted version",
                )
            interface = (
                parsed.interface.model_dump(exclude_none=True)
                if parsed.interface
                else {}
            )
            release.manifest_json = parsed.manifest
            release.interface_json = interface
            release.scan_status = "passed"
            final_key = self._storage_key(plugin.id, release.id, release.sha256)
            if release.storage_key != final_key:
                final_object_created = plugin_package_storage.put_immutable(
                    final_key, package
                )
                release.storage_key = final_key
            staging_report = release.scan_report_json or {}
            requested_visibility = staging_report.get("requestedVisibility")
            pending_access = staging_report.get("pendingAccess")
            task_binding = staging_report.get("taskBinding")
            scanned_report = self._scan_report(
                parsed,
                security_report,
                provenance={
                    "kind": submission.purpose,
                    "submitterUserId": user_id,
                    "submissionId": submission.id,
                },
            )
            if requested_visibility in {"personal", "workspace", "public"}:
                scanned_report["requestedVisibility"] = requested_visibility
            if isinstance(pending_access, dict):
                scanned_report["pendingAccess"] = pending_access
            if isinstance(task_binding, dict):
                scanned_report["taskBinding"] = task_binding
            release.scan_report_json = scanned_report
            if submission.purpose == "restricted_share":
                plugin.visibility = "personal"
                if private_first_install and plugin.status == "deleted":
                    # The deleted release is historical; promote the confirmed package.
                    plugin.latest_release_id = 0
                self._finalize_release(db, plugin=plugin, release=release)
                submission.status = "approved"
                submission.reviewed_at = datetime.now()
                if isinstance(pending_access, dict):
                    self._apply_pending_personal_access(
                        db,
                        plugin=plugin,
                        owner_user_id=user_id,
                        pending_access=pending_access,
                    )
            else:
                if plugin.status not in {"published", "unpublished"}:
                    plugin.status = "pending_review"
                    if requested_visibility in {"workspace", "public"}:
                        plugin.visibility = requested_visibility
                submission.status = "pending"
            db.commit()
            if staging_key != final_key:
                try:
                    plugin_package_storage.delete(staging_key)
                except Exception:
                    pass
        except Exception as exc:
            db.rollback()
            if final_object_created and final_key:
                try:
                    plugin_package_storage.delete(final_key)
                except Exception:
                    pass
            failed_submission = db.get(PluginSubmission, submission_id)
            failed_release = db.get(PluginRelease, release_id)
            if failed_submission:
                failed_submission.status = "rejected"
                failed_submission.review_note = str(exc)[:2000]
                failed_submission.reviewed_at = datetime.now()
            if failed_release:
                failed_release.status = "rejected"
                failed_release.scan_status = "failed"
                failed_release.scan_report_json = {"error": str(exc)[:1000]}
            db.commit()
            if (
                isinstance(exc, HTTPException)
                and isinstance(exc.detail, dict)
                and exc.detail.get("code") == "PRIVATE_FIRST_INSTALL_CONFLICT"
            ):
                self._delete_submission_object_best_effort(staging_key)
            raise
        for storage_key in reclaimed_shares:
            self._delete_submission_object_best_effort(storage_key)
        db.refresh(submission)
        if submission.status == "approved":
            self._notify_release_available(db, submission.release_id)
        return self._submission_item(submission)

    def get_submission(
        self, db: Session, *, user_id: int, submission_id: int, is_admin: bool = False
    ) -> PluginSubmissionItem:
        submission = db.get(PluginSubmission, submission_id)
        if not submission or (not is_admin and submission.submitter_user_id != user_id):
            raise HTTPException(status_code=404, detail="Submission not found")
        return self._submission_item(submission)

    def list_submissions(
        self, db: Session, *, status: str | None = None
    ) -> PluginSubmissionListResponse:
        query = db.query(PluginSubmission)
        if status:
            query = query.filter(PluginSubmission.status == status)
        rows = query.order_by(PluginSubmission.submitted_at.desc()).all()
        return PluginSubmissionListResponse(
            items=[self._submission_item(row) for row in rows]
        )

    def review_submission(
        self,
        db: Session,
        *,
        reviewer_user_id: int,
        submission_id: int,
        approved: bool,
        note: str,
    ) -> PluginSubmissionItem:
        submission = (
            db.query(PluginSubmission)
            .filter(PluginSubmission.id == submission_id)
            .with_for_update()
            .first()
        )
        if not submission or submission.status != "pending":
            raise HTTPException(status_code=404, detail="Pending submission not found")
        plugin = db.get(Plugin, submission.plugin_id)
        release = db.get(PluginRelease, submission.release_id)
        if not plugin or not release:
            raise HTTPException(
                status_code=404, detail="Submission resources not found"
            )
        if approved and (
            release.scan_status != "passed" or release.status == "rejected"
        ):
            raise HTTPException(
                status_code=409, detail="Submission release has not passed scanning"
            )
        submission.status = "approved" if approved else "rejected"
        submission.reviewer_user_id = reviewer_user_id
        submission.review_note = (note or "")[:2000]
        submission.reviewed_at = datetime.now()
        if approved:
            requested = self._requested_visibility_for_release(
                release,
                fallback=(
                    "personal"
                    if submission.purpose == "restricted_share"
                    else "workspace"
                ),
            )
            if requested in {"workspace", "public"} and plugin.visibility == "personal":
                self._clear_plugin_grants(db, plugin_id=plugin.id)
                plugin.allow_copy = False
            if requested in {"personal", "workspace", "public"}:
                plugin.visibility = requested
            self._finalize_release(db, plugin=plugin, release=release)
        else:
            release.status = "rejected"
            has_published = (
                db.query(PluginRelease)
                .filter(
                    PluginRelease.plugin_id == plugin.id,
                    PluginRelease.status == "ready",
                )
                .first()
            )
            if plugin.status != "unpublished":
                plugin.status = "published" if has_published else "draft"
        db.commit()
        db.refresh(submission)
        if approved:
            self._notify_release_available(db, submission.release_id)
        return self._submission_item(submission)

    @staticmethod
    def _release_listing_copy(release: PluginRelease) -> tuple[str, str]:
        listing = (release.scan_report_json or {}).get("listing") or {}
        manifest = release.manifest_json or {}
        description = listing.get("descriptionMd") or manifest.get("description") or ""
        return listing.get("summary") or description[:500], description[:8192]

    def _apply_release_listing(
        self,
        plugin: Plugin,
        release: PluginRelease,
        previous_release: PluginRelease | None,
    ) -> None:
        listing = (release.scan_report_json or {}).get("listing") or {}
        manifest = release.manifest_json or {}
        interface = release.interface_json or {}
        plugin.name = listing.get("name") or manifest.get("name") or plugin.name
        plugin.display_name = (
            listing.get("displayName")
            or interface.get("displayName")
            or plugin.display_name
        )
        summary, description = self._release_listing_copy(release)
        previous_copy = (
            self._release_listing_copy(previous_release) if previous_release else None
        )
        # Only advance package-owned copy; preserve marketplace edits, including blanks.
        if previous_copy is None or plugin.summary == previous_copy[0]:
            plugin.summary = summary
        if previous_copy is None or plugin.description_md == previous_copy[1]:
            plugin.description_md = description
        plugin.interface_json = interface
        plugin.category = str(interface.get("category") or plugin.category or "")

    def _should_promote_latest(
        self, db: Session, plugin: Plugin, release: PluginRelease
    ) -> bool:
        if not plugin.latest_release_id:
            return True
        current = db.get(PluginRelease, plugin.latest_release_id)
        if not current:
            return True
        try:
            return Version(release.version) > Version(current.version)
        except ValueError:
            return release.id >= current.id

    def _publish_release(
        self,
        db: Session,
        *,
        plugin: Plugin,
        package: bytes,
        parsed: PluginUploadInfo,
        security_report: dict[str, Any],
        storage: PluginPackageStorage | None = None,
        created_by_user_id: int | None = None,
        publication_revision_id: int = 0,
        source_commit_sha: str = "",
        provenance: dict[str, Any] | None = None,
        defer_commit: bool = False,
    ) -> PublishedRelease:
        """Persist one ready release and clean up its object on transaction failure."""
        from app.services.plugin_publication_artifact import release_source_tree

        release_source_tree(package)
        if not parsed.version:
            raise HTTPException(status_code=422, detail="Plugin version is required")
        self._validate_version(parsed.version)
        digest = hashlib.sha256(package).hexdigest()
        existing = (
            db.query(PluginRelease)
            .filter(
                PluginRelease.plugin_id == plugin.id,
                PluginRelease.version == parsed.version,
            )
            .with_for_update()
            .first()
        )
        if existing:
            self.validate_release_content(digest, existing.sha256)
            if existing.status == "ready" and existing.scan_status == "passed":
                return PublishedRelease(release=existing, created=False)
            raise HTTPException(
                status_code=409, detail="Plugin version publication is incomplete"
            )

        interface = (
            parsed.interface.model_dump(exclude_none=True) if parsed.interface else {}
        )
        release = PluginRelease(
            plugin_id=plugin.id,
            version=parsed.version,
            manifest_json=parsed.manifest,
            interface_json=interface,
            storage_key="pending",
            sha256=digest,
            size_bytes=len(package),
            status="processing",
            scan_status="passed",
            scan_report_json=self._scan_report(
                parsed,
                security_report,
                provenance=provenance,
            ),
            created_by_user_id=created_by_user_id or 0,
            publication_revision_id=publication_revision_id,
            source_commit_sha=source_commit_sha,
        )
        db.add(release)
        db.flush()
        package_storage = storage or plugin_package_storage
        object_key = self._storage_key(plugin.id, release.id, digest)
        release.storage_key = object_key
        object_created = False
        try:
            object_created = package_storage.put_immutable(object_key, package)
            self._finalize_release(db, plugin=plugin, release=release)
            if defer_commit:
                db.flush()
            else:
                db.commit()
        except Exception:
            db.rollback()
            if object_created:
                try:
                    package_storage.delete(object_key)
                except Exception:
                    pass
            raise
        if not defer_commit:
            db.refresh(release)
        return PublishedRelease(release=release, created=True)

    def _finalize_release(
        self, db: Session, *, plugin: Plugin, release: PluginRelease
    ) -> None:
        """Apply the shared processing -> ready -> published transition."""
        if release.scan_status != "passed" or release.status == "rejected":
            raise HTTPException(
                status_code=409, detail="Release has not passed package scanning"
            )
        now = datetime.now()
        release.status = "ready"
        if unset_datetime(release.published_at) is None:
            release.published_at = now
        # Shipping a release must not undo an administrator's delisting decision.
        if plugin.status != "unpublished":
            plugin.status = "published"
        if self._should_promote_latest(db, plugin, release):
            previous_release = (
                db.get(PluginRelease, plugin.latest_release_id)
                if plugin.latest_release_id
                else None
            )
            self._apply_release_listing(plugin, release, previous_release)
            plugin.latest_release_id = release.id
        if unset_datetime(plugin.published_at) is None:
            plugin.published_at = now

    @staticmethod
    def _validate_personal_manifest_name(
        plugin: Plugin, parsed: PluginUploadInfo
    ) -> None:
        if parsed.name in {".", ".."} or any(
            character in parsed.name for character in ("/", "\\", ":", "\0")
        ):
            raise HTTPException(
                status_code=422,
                detail="Personal plugin manifest name must be a safe path component",
            )
        manifest_slug = re.sub(r"[^a-z0-9._-]+", "-", parsed.name.lower())
        if manifest_slug != plugin.slug:
            raise HTTPException(
                status_code=422,
                detail="Personal plugin slug must match the manifest name",
            )

    def _analyze_package(
        self, package: bytes
    ) -> tuple[PluginUploadInfo, dict[str, Any]]:
        security_report = self._scan_package(package)
        parsed = plugin_package_parser.parse_package(package)
        if not parsed.version:
            raise HTTPException(status_code=422, detail="Plugin version is required")
        self._validate_version(parsed.version)
        return parsed, security_report

    def _scan_report(
        self,
        parsed: PluginUploadInfo,
        security_report: dict[str, Any],
        *,
        provenance: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        report: dict[str, Any] = {
            "components": parsed.components.model_dump(exclude_none=True),
            "listing": {
                "name": parsed.name,
                "displayName": parsed.displayName,
                "summary": parsed.description[:500],
                "descriptionMd": parsed.description,
            },
            "checks": [
                "zip_paths",
                "manifest",
                "checksum",
                "package_size",
                "expanded_size",
                "sensitive_files",
            ],
            **security_report,
        }
        if provenance:
            report["provenance"] = provenance
        if parsed.connectionBundle:
            report["connectionBundle"] = True
        return report

    def create_upstream(
        self, db: Session, *, request: PluginUpstreamCreateRequest
    ) -> PluginUpstreamItem:
        self._validate_slug(request.slug)
        if request.upstreamUrl.strip():
            try:
                validate_upstream_url(request.upstreamUrl)
            except UpstreamFetchError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
        if (
            db.query(Plugin)
            .filter(
                Plugin.catalog_namespace == ENTERPRISE_CATALOG_NAMESPACE,
                Plugin.slug == request.slug,
            )
            .first()
        ):
            raise HTTPException(status_code=409, detail="Plugin slug already exists")
        plugin = Plugin(
            catalog_namespace=ENTERPRISE_CATALOG_NAMESPACE,
            slug=request.slug,
            name=request.slug,
            display_name=request.displayName,
            listing_type=request.listingType,
            source_type="mirror",
            source_provider="codex",
            keywords_json=[],
            interface_json={},
            visibility="workspace",
            status="draft",
        )
        db.add(plugin)
        db.flush()
        upstream = PluginUpstream(
            plugin_id=plugin.id,
            provider="codex",
            marketplace_name=request.marketplaceName,
            remote_plugin_id=request.remotePluginId,
            upstream_url=request.upstreamUrl,
            license_info=request.licenseInfo,
            sync_enabled=True,
            sync_policy=request.syncPolicy,
        )
        db.add(upstream)
        db.commit()
        db.refresh(upstream)
        return self._upstream_item(upstream)

    def update_upstream_policy(
        self,
        db: Session,
        *,
        upstream_id: int,
        sync_policy: str,
    ) -> PluginUpstreamItem:
        if sync_policy not in {"auto_after_scan", "review_required"}:
            raise HTTPException(status_code=422, detail="Invalid upstream sync policy")
        upstream = db.get(PluginUpstream, upstream_id)
        if not upstream:
            raise HTTPException(status_code=404, detail="Plugin upstream not found")
        upstream.sync_policy = sync_policy
        db.commit()
        db.refresh(upstream)
        return self._upstream_item(upstream)

    def configure_controlled_upstream(
        self,
        db: Session,
        *,
        slug: str,
        display_name: str,
        marketplace_name: str,
        remote_plugin_id: str,
        upstream_url: str,
        license_info: str,
        listing_type: str = "plugin",
        visibility: str = "workspace",
        sync_policy: str = "auto_after_scan",
    ) -> PluginUpstreamItem:
        """Create or update a controlled mirror without a repository snapshot."""
        self._validate_slug(slug)
        validate_upstream_url(upstream_url)
        if listing_type not in {"plugin", "skill"}:
            raise HTTPException(status_code=422, detail="Invalid plugin listing type")
        if visibility not in {"workspace", "public"}:
            raise HTTPException(status_code=422, detail="Invalid plugin visibility")
        if sync_policy not in {"auto_after_scan", "review_required"}:
            raise HTTPException(status_code=422, detail="Invalid upstream sync policy")
        catalog_namespace = catalog_namespace_for_visibility(visibility)
        plugin = (
            db.query(Plugin)
            .filter(
                Plugin.catalog_namespace == catalog_namespace,
                Plugin.slug == slug,
            )
            .with_for_update()
            .first()
        )
        if not plugin:
            plugin = Plugin(
                catalog_namespace=catalog_namespace,
                slug=slug,
                name=remote_plugin_id,
                display_name=display_name,
                listing_type=listing_type,
                source_type="mirror",
                source_provider="wework",
                owner_user_id=0,
                keywords_json=[],
                interface_json={},
                visibility=visibility,
                status="draft",
            )
            db.add(plugin)
            db.flush()
        else:
            # Accept legacy Codex-labeled mirrors so re-bootstrap can reclassify
            # them as Wework domestic-public adaptations.
            controlled_sources = {
                ("native", "wework"),
                ("mirror", "wework"),
                ("mirror", "codex"),
            }
            if (
                plugin.owner_user_id != 0
                or (plugin.source_type, plugin.source_provider)
                not in controlled_sources
            ):
                raise HTTPException(
                    status_code=409,
                    detail="Plugin slug is owned by a different publisher",
                )
            if plugin.listing_type != listing_type:
                raise HTTPException(
                    status_code=409,
                    detail="Plugin listing type cannot be changed",
                )

        # Publish identity is Wework domestic public; upstream fetch still uses
        # the Codex/OpenAI marketplace coordinates below.
        plugin.source_type = "mirror"
        plugin.source_provider = "wework"
        plugin.name = remote_plugin_id
        plugin.display_name = display_name
        plugin.visibility = visibility
        upstream = (
            db.query(PluginUpstream)
            .filter(PluginUpstream.plugin_id == plugin.id)
            .with_for_update()
            .first()
        )
        if not upstream:
            upstream = PluginUpstream(plugin_id=plugin.id)
            db.add(upstream)
        upstream.provider = "codex"
        upstream.marketplace_name = marketplace_name
        upstream.remote_plugin_id = remote_plugin_id
        upstream.upstream_url = upstream_url
        upstream.license_info = license_info
        upstream.sync_enabled = True
        upstream.sync_policy = sync_policy
        db.commit()
        db.refresh(upstream)
        return self._upstream_item(upstream)

    def list_upstreams(self, db: Session) -> PluginUpstreamListResponse:
        rows = db.query(PluginUpstream).order_by(PluginUpstream.id.desc()).all()
        return PluginUpstreamListResponse(
            items=[self._upstream_item(row) for row in rows]
        )

    def sync_upstream(self, db: Session, *, upstream_id: int) -> PluginUpstreamItem:
        upstream = db.get(PluginUpstream, upstream_id)
        if not upstream or not upstream.sync_enabled:
            raise HTTPException(status_code=404, detail="Enabled upstream not found")
        upstream.last_checked_at = datetime.now()
        try:
            package = fetch_upstream_package(upstream.upstream_url)
            self._scan_package(package)
            package = self._select_upstream_plugin_package(
                package, upstream.remote_plugin_id
            )
            adapted = adapt_upstream_package(
                provider=upstream.provider,
                marketplace_name=upstream.marketplace_name,
                remote_plugin_id=upstream.remote_plugin_id,
                package=package,
            )
            package = adapted.package
            parsed = plugin_package_parser.parse_package(package)
            version = parsed.version
            if not version:
                raise ValueError("Upstream plugin version is required")
            self._validate_version(version)
            if parsed.name != upstream.remote_plugin_id:
                raise ValueError(
                    "Upstream package does not contain the selected plugin"
                )
            upstream.last_seen_version = version
            existing = (
                db.query(PluginRelease)
                .filter(
                    PluginRelease.plugin_id == upstream.plugin_id,
                    PluginRelease.version == version,
                )
                .first()
            )
            plugin = db.get(Plugin, upstream.plugin_id)
            previous_release_id = plugin.latest_release_id if plugin else 0
            latest = (
                db.get(PluginRelease, plugin.latest_release_id)
                if plugin and plugin.latest_release_id
                else None
            )
            is_newer = not latest or Version(version) > Version(latest.version)
            if existing:
                self._verify_existing_upstream_release(existing, package)
                if upstream.sync_policy == "auto_after_scan" and is_newer:
                    self._publish_staged_mirrored_release(db, plugin, existing)
            elif is_newer:
                if upstream.sync_policy == "review_required":
                    self._stage_mirrored_release(
                        db,
                        upstream,
                        parsed,
                        package,
                        adapted=adapted,
                    )
                else:
                    self._publish_mirrored_release(
                        db,
                        upstream,
                        parsed,
                        package,
                        adapted=adapted,
                    )
            upstream.last_synced_at = datetime.now()
            upstream.last_error = ""
            db.commit()
        except Exception as exc:
            db.rollback()
            failed = db.get(PluginUpstream, upstream_id)
            if failed:
                failed.last_checked_at = datetime.now()
                failed.last_error = str(exc)[:1000]
                db.commit()
            raise
        db.refresh(upstream)
        plugin = db.get(Plugin, upstream.plugin_id)
        if (
            plugin
            and plugin.latest_release_id
            and plugin.latest_release_id != previous_release_id
        ):
            self._notify_release_available(db, plugin.latest_release_id)
        return self._upstream_item(upstream)

    def sync_enabled_upstreams(self, db: Session) -> list[PluginUpstreamItem]:
        upstreams: Iterable[PluginUpstream] = (
            db.query(PluginUpstream).filter(PluginUpstream.sync_enabled).all()
        )
        results: list[PluginUpstreamItem] = []
        for upstream in upstreams:
            try:
                results.append(self.sync_upstream(db, upstream_id=upstream.id))
            except Exception:
                db.rollback()
        return results

    def _publish_staged_mirrored_release(
        self,
        db: Session,
        plugin: Plugin | None,
        release: PluginRelease,
    ) -> None:
        """Publish a pending mirror after its policy changes to automatic."""
        if release.status == "ready":
            return
        if not plugin or release.status != "processing":
            return
        submission = (
            db.query(PluginSubmission)
            .filter(
                PluginSubmission.release_id == release.id,
                PluginSubmission.status == "pending",
            )
            .with_for_update()
            .first()
        )
        if not submission:
            raise ValueError("Pending mirrored release has no review submission")
        submission.status = "approved"
        submission.review_note = "Automatically published after scan policy change"
        submission.reviewed_at = datetime.now()
        self._finalize_release(db, plugin=plugin, release=release)

    def _publish_mirrored_release(
        self,
        db,
        upstream,
        parsed,
        package: bytes,
        *,
        adapted: AdaptedUpstreamPackage,
    ) -> None:
        plugin = db.get(Plugin, upstream.plugin_id)
        if not plugin:
            raise ValueError("Upstream plugin identity is missing")
        security_report = self._scan_package(package)
        self._publish_release(
            db,
            plugin=plugin,
            package=package,
            parsed=parsed,
            security_report=security_report,
            provenance=self._upstream_provenance(upstream, adapted),
        )

    def _stage_mirrored_release(
        self,
        db: Session,
        upstream: PluginUpstream,
        parsed: PluginUploadInfo,
        package: bytes,
        *,
        adapted: AdaptedUpstreamPackage,
    ) -> None:
        """Store a scanned mirror candidate without changing the catalog latest."""
        plugin = db.get(Plugin, upstream.plugin_id)
        if not plugin or not parsed.version:
            raise ValueError("Upstream plugin identity or version is missing")
        security_report = self._scan_package(package)
        digest = hashlib.sha256(package).hexdigest()
        interface = (
            parsed.interface.model_dump(exclude_none=True) if parsed.interface else {}
        )
        release = PluginRelease(
            plugin_id=plugin.id,
            version=parsed.version,
            manifest_json=parsed.manifest,
            interface_json=interface,
            storage_key="pending",
            sha256=digest,
            size_bytes=len(package),
            status="processing",
            scan_status="passed",
            scan_report_json=self._scan_report(
                parsed,
                security_report,
                provenance=self._upstream_provenance(upstream, adapted),
            ),
        )
        db.add(release)
        db.flush()
        object_key = self._storage_key(plugin.id, release.id, digest)
        release.storage_key = object_key
        object_created = False
        try:
            object_created = plugin_package_storage.put_immutable(object_key, package)
            db.add(
                PluginSubmission(
                    plugin_id=plugin.id,
                    release_id=release.id,
                    submitter_user_id=0,
                    status="pending",
                )
            )
            if plugin.status not in {"published", "unpublished"}:
                plugin.status = "pending_review"
            db.flush()
        except Exception:
            db.rollback()
            if object_created:
                try:
                    plugin_package_storage.delete(object_key)
                except Exception:
                    pass
            raise

    def _upstream_provenance(
        self,
        upstream: PluginUpstream,
        adapted: AdaptedUpstreamPackage,
    ) -> dict[str, Any]:
        return {
            "kind": "upstream",
            "provider": upstream.provider,
            "marketplace": upstream.marketplace_name,
            "remotePluginId": upstream.remote_plugin_id,
            "upstreamUrl": upstream.upstream_url,
            **(
                {
                    "adapter": adapted.adapter,
                    "adapterVersion": adapted.adapter_version,
                    "upstreamVersion": adapted.upstream_version,
                }
                if adapted.adapter
                else {}
            ),
        }

    def _verify_existing_upstream_release(
        self, release: PluginRelease, package: bytes
    ) -> None:
        """Reject mutable upstream content published under an existing version."""
        if release.sha256 == hashlib.sha256(package).hexdigest():
            return
        existing_package = plugin_package_storage.get(release.storage_key)
        ignored_paths = {"UPSTREAM.md", "upstream.lock.json"}
        if self._package_tree_digest(
            existing_package, ignored_paths=ignored_paths
        ) != self._package_tree_digest(package, ignored_paths=ignored_paths):
            raise ValueError(
                f"Upstream version {release.version} changed content without "
                "a version bump"
            )

    def _package_tree_digest(self, package: bytes, *, ignored_paths: set[str]) -> str:
        digest = hashlib.sha256()
        with zipfile.ZipFile(BytesIO(package)) as archive:
            for member in sorted(archive.infolist(), key=lambda item: item.filename):
                if member.is_dir() or member.filename in ignored_paths:
                    continue
                digest.update(member.filename.encode("utf-8"))
                digest.update(b"\0")
                content = archive.read(member)
                if member.filename.endswith(".py"):
                    try:
                        content = ast.dump(
                            ast.parse(content.decode("utf-8")),
                            include_attributes=False,
                        ).encode("utf-8")
                    except (SyntaxError, UnicodeDecodeError):
                        pass
                digest.update(content)
                digest.update(b"\0")
        return digest.hexdigest()

    def _select_upstream_plugin_package(
        self, package: bytes, remote_plugin_id: str
    ) -> bytes:
        """Extract the selected plugin from a multi-plugin Codex marketplace ZIP."""
        try:
            with zipfile.ZipFile(BytesIO(package)) as archive:
                candidates: list[tuple[str, str]] = []
                for name in archive.namelist():
                    for manifest_path in (
                        ".codex-plugin/plugin.json",
                        ".claude-plugin/plugin.json",
                    ):
                        if not name.endswith(manifest_path):
                            continue
                        try:
                            manifest = json.loads(archive.read(name).decode("utf-8"))
                        except (KeyError, UnicodeDecodeError, json.JSONDecodeError):
                            continue
                        plugin_name = str(manifest.get("name") or "")
                        if plugin_name == remote_plugin_id:
                            candidates.append((name[: -len(manifest_path)], name))
                if not candidates:
                    return package
                root, _ = sorted(candidates, key=lambda item: len(item[0]))[0]
                output = BytesIO()
                with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as selected:
                    for member in archive.infolist():
                        if member.is_dir() or not member.filename.startswith(root):
                            continue
                        relative = member.filename[len(root) :]
                        if relative:
                            copied = zipfile.ZipInfo(relative, member.date_time)
                            copied.create_system = member.create_system
                            copied.external_attr = member.external_attr
                            copied.internal_attr = member.internal_attr
                            copied.flag_bits = member.flag_bits
                            copied.compress_type = zipfile.ZIP_DEFLATED
                            selected.writestr(copied, archive.read(member))
                return output.getvalue()
        except zipfile.BadZipFile:
            return package

    def _to_marketplace_item(
        self,
        db,
        plugin,
        release,
        *,
        user_id: int | None,
        device_id: str | None = None,
        installed: Kind | None = None,
        installed_preloaded: bool = False,
        owner: User | None = None,
        grants: list[ResourceMember] | None = None,
        device_row: PluginDeviceInstallation | None = None,
        resolve_package_assets: bool = True,
    ):
        if installed is None and not installed_preloaded and user_id is not None:
            installed = self._find_installed(db, user_id=user_id, plugin_id=plugin.id)
        installed_spec = installed.json.get("spec", {}) if installed else {}
        if device_row is None and installed and device_id:
            device_row = self._device_installation(db, installed.id, device_id)
        installed_for_device = bool(
            installed
            and installed.is_active
            and (not device_id or device_has_materialized_release(device_row))
        )
        source_provider = self._source_provider(plugin)
        scan_report = release.scan_report_json or {}
        if grants is None:
            grants = self._plugin_grants(db, plugin.id)
        if owner is None and plugin.owner_user_id:
            owner = db.get(User, plugin.owner_user_id)
        access_role = (
            "owner"
            if user_id is not None and plugin.owner_user_id == user_id
            else "recipient" if plugin.visibility == "personal" else "catalog"
        )
        return PluginMarketplaceItem(
            id=plugin.id,
            catalogNamespace=plugin.catalog_namespace,
            originPersonalPluginId=plugin.origin_plugin_id or None,
            remotePluginId=f"wegent~Plugin_{plugin.id}",
            name=plugin.name,
            displayName=plugin.display_name,
            description=plugin.summary or plugin.description_md,
            version=release.version,
            author=None,
            visibility=plugin.visibility,
            featured=is_featured_rank(plugin.featured_rank),
            installed=installed_for_device,
            installedPluginId=(
                installed.id if installed and installed.is_active else None
            ),
            enabled=(
                bool(installed_spec.get("enabled")) if installed_for_device else False
            ),
            interface=self._marketplace_interface(
                release,
                plugin,
                resolve_package_assets=resolve_package_assets,
            ),
            components=scan_report.get("components") or {},
            manifest=release.manifest_json or {},
            ownerUserId=plugin.owner_user_id or 0,
            ownerDisplayName=owner.user_name if owner else "",
            accessRole=access_role,
            allowCopy=bool(plugin.allow_copy),
            grantUserCount=sum(grant.entity_type == "user" for grant in grants),
            grantNamespaceCount=sum(
                grant.entity_type == "namespace" for grant in grants
            ),
            latestReleaseId=release.id,
            connectionReleaseSha256=(
                release.sha256
                if self._is_connection_release(release)
                or (
                    installed
                    and (installed_spec.get("sourcePayload") or {}).get(
                        "confirmedRelease"
                    )
                    is not None
                )
                else None
            ),
            listingType=plugin.listing_type,
            sourceProvider=source_provider,
            sourceLabel=self._source_label(plugin),
            updateAvailable=bool(
                installed_for_device
                and (
                    installed_spec.get("releaseId") != release.id
                    or (
                        device_row is not None
                        and device_row.actual_release_id != release.id
                    )
                )
            ),
            currentDeviceInstallation=(
                device_installation_item(device_row).model_copy(
                    update={"deviceId": device_id or device_row.device_id}
                )
                if device_row and installed and installed.is_active
                else None
            ),
        )

    def _marketplace_interface(
        self,
        release: PluginRelease,
        plugin: Plugin,
        *,
        resolve_package_assets: bool = True,
    ) -> dict[str, Any] | None:
        interface = release.interface_json or plugin.interface_json or {}
        asset_values = (
            interface.get("composerIcon"),
            interface.get("logo"),
            interface.get("logoDark"),
        )
        if not any(
            isinstance(value, str) and value.startswith(("./", "assets/"))
            for value in asset_values
        ):
            return interface or None
        if not resolve_package_assets:
            # List path must stay light; detail views can resolve package assets.
            return interface or None
        cache_key = release.sha256 or release.storage_key
        cached = self._resolved_interface_cache.get(cache_key)
        if cached is not None:
            self._resolved_interface_cache.move_to_end(cache_key)
            return cached
        try:
            package = plugin_package_storage.get(release.storage_key)
            resolved = plugin_package_parser.resolve_interface_assets(
                package,
                interface,
            )
        except (PluginPackageStorageError, HTTPException, ValueError):
            return interface or None
        self._resolved_interface_cache[cache_key] = resolved
        self._resolved_interface_cache.move_to_end(cache_key)
        while (
            len(self._resolved_interface_cache) > MAX_RESOLVED_INTERFACE_CACHE_ENTRIES
        ):
            self._resolved_interface_cache.popitem(last=False)
        return resolved or None

    def _device_installation(
        self,
        db: Session,
        installed_kind_id: int,
        device_id: str,
    ) -> PluginDeviceInstallation | None:
        installed = db.get(Kind, installed_kind_id)
        if installed is None:
            return None
        return plugin_device_rows(
            db, installed.user_id, device_id, installed_ids=[installed_kind_id]
        ).get(installed_kind_id)

    def _installed_payload(self, plugin: Plugin, release: PluginRelease) -> dict:
        components = components_with_manifest_account_auth(
            (release.scan_report_json or {}).get("components") or {},
            release.manifest_json or {},
        )
        return {
            "apiVersion": "agent.wecode.io/v1",
            "kind": "InstalledPlugin",
            "metadata": {
                "name": self._kind_name(plugin.catalog_namespace, plugin.slug),
                "namespace": "default",
            },
            "spec": {
                "revision": 1,
                "source": {
                    "type": "marketplace",
                    "providerKey": "wegent-market",
                    "pluginKey": plugin.name,
                    "catalogItemId": str(plugin.id),
                    "marketplace": marketplace_name_for_visibility(plugin.visibility),
                },
                "origin": "market",
                "pluginId": plugin.id,
                "releaseId": release.id,
                "desiredVersion": release.version,
                "updatePolicy": "auto",
                "sourceProvider": self._source_provider(plugin),
                "sourceLabel": self._source_label(plugin),
                "visibility": plugin.visibility,
                "displayName": plugin.display_name,
                "description": plugin.summary or plugin.description_md,
                "version": release.version,
                "installState": "installed",
                "enabled": True,
                "componentStates": self._component_states(components),
                "manifest": release.manifest_json,
                "components": components,
                "interface": release.interface_json or None,
                "packageRef": {
                    "storageKey": release.storage_key,
                    "checksum": f"sha256:{release.sha256}",
                    "sizeBytes": release.size_bytes,
                },
                "sourcePayload": {
                    "releaseId": release.id,
                    **(
                        {"builtinCloud": True}
                        if plugin.owner_user_id == 0
                        and plugin.catalog_namespace == OFFICIAL_CATALOG_NAMESPACE
                        and (release.manifest_json or {}).get("weworkBuiltin") is True
                        else {}
                    ),
                    **(
                        {"connectionBundle": True}
                        if self._is_connection_release(release)
                        else {}
                    ),
                },
            },
            "status": {"state": "PendingSync"},
        }

    @staticmethod
    def _is_connection_release(release: PluginRelease) -> bool:
        return (release.scan_report_json or {}).get("connectionBundle") is True

    @staticmethod
    def _verify_release_confirmation(
        release: PluginRelease,
        confirmation: PluginReleaseConfirmation | None,
        installed: Kind | None,
    ) -> dict | None:
        previous = (
            (installed.json["spec"].get("sourcePayload") or {}).get("confirmedRelease")
            if installed is not None
            else None
        )
        if (
            previous is None
            and confirmation is None
            and not PluginMarketplaceService._is_connection_release(release)
        ):
            return None
        expected = {"version": release.version, "sha256": release.sha256}
        if confirmation is not None:
            if confirmation.model_dump() != expected:
                raise HTTPException(409, "PLUGIN_RELEASE_CONFIRMATION_CHANGED")
        elif (
            previous != expected
            or installed is None
            or installed.json["spec"]["releaseId"] != release.id
        ):
            raise HTTPException(409, "PLUGIN_RELEASE_CONFIRMATION_REQUIRED")
        return expected

    def _installable_release(self, db, plugin, release_id):
        selected_id = release_id or plugin.latest_release_id
        release = db.get(PluginRelease, selected_id) if selected_id else None
        if (
            not release
            or release.plugin_id != plugin.id
            or release.status != "ready"
            or release.scan_status != "passed"
        ):
            raise HTTPException(status_code=404, detail="Installable release not found")
        return release

    def _latest_release(self, db, plugin):
        if not plugin.latest_release_id:
            return None
        release = db.get(PluginRelease, plugin.latest_release_id)
        if not release or release.status != "ready" or release.scan_status != "passed":
            return None
        return release

    def _published_plugin(self, db, plugin_id, *, user_id: int | None = None):
        plugin = db.get(Plugin, plugin_id)
        if (
            not plugin
            or plugin.status != "published"
            or plugin.visibility not in {"personal", "workspace", "public"}
        ):
            raise HTTPException(status_code=404, detail="Marketplace plugin not found")
        if user_id is not None and not self._can_access_plugin(
            db, plugin=plugin, user_id=user_id
        ):
            raise HTTPException(status_code=404, detail="Marketplace plugin not found")
        return plugin

    def _can_access_plugin(
        self,
        db: Session,
        *,
        plugin: Plugin,
        user_id: int | None,
        grants: list[ResourceMember] | None = None,
        access_context: _UserPluginAccessContext | None = None,
    ) -> bool:
        """Apply optional direct-user or department grants to workspace plugins.

        Args:
            db: Database session
            plugin: Plugin to check access for
            user_id: User ID, or None for unauthenticated access
            grants: Optional preloaded approved plugin grants
            access_context: Optional preloaded user/namespace membership

        Returns:
            True if user can access plugin, False otherwise

        Notes:
            - Public plugins are accessible to everyone (including unauthenticated users)
            - Owner can always access their own plugins
            - Workspace plugins with no user_id return False (require authentication)
        """
        # Public plugins are accessible to everyone
        if plugin.visibility == "public":
            return True

        # Unauthenticated users can only access public plugins
        if user_id is None:
            return False

        # Owner can always access their own plugins
        if plugin.owner_user_id == user_id:
            return True

        if grants is None:
            plugin_type_values = (ResourceType.PLUGIN.value, ResourceType.PLUGIN.name)
            approved_values = (MemberStatus.APPROVED.value, MemberStatus.APPROVED.name)
            grants = (
                db.query(ResourceMember)
                .filter(
                    ResourceMember.resource_type.in_(plugin_type_values),
                    ResourceMember.resource_id == plugin.id,
                    ResourceMember.status.in_(approved_values),
                )
                .all()
            )
        if not grants:
            return plugin.visibility == "workspace"
        if any(
            grant.entity_type == "user" and grant.entity_id == str(user_id)
            for grant in grants
        ):
            return True
        granted_namespace_ids = {
            grant.entity_id for grant in grants if grant.entity_type == "namespace"
        }
        if not granted_namespace_ids:
            return False

        if access_context is None:
            access_context = self._load_user_plugin_access_context(
                db,
                user_id=user_id,
                grants_by_plugin_id={plugin.id: grants},
            )
        if access_context is None:
            return False
        if access_context.namespace_ids & granted_namespace_ids:
            return True
        if not access_context.namespace_names:
            return False
        granted_names = [
            access_context.namespace_names_by_id[namespace_id]
            for namespace_id in granted_namespace_ids
            if namespace_id in access_context.namespace_names_by_id
        ]
        return any(
            member_name == granted_name or member_name.startswith(f"{granted_name}/")
            for member_name in access_context.namespace_names
            for granted_name in granted_names
        )

    def _load_user_plugin_access_context(
        self,
        db: Session,
        *,
        user_id: int | None,
        grants_by_plugin_id: dict[int, list[ResourceMember]],
    ) -> _UserPluginAccessContext | None:
        """Load user namespace membership once for a marketplace list/access pass."""
        if user_id is None:
            return None

        approved_values = (MemberStatus.APPROVED.value, MemberStatus.APPROVED.name)
        user_namespaces = (
            db.query(Namespace.id, Namespace.name)
            .join(
                ResourceMember,
                and_(
                    ResourceMember.resource_type == "Namespace",
                    ResourceMember.resource_id == Namespace.id,
                ),
            )
            .filter(
                ResourceMember.entity_type == "user",
                ResourceMember.entity_id == str(user_id),
                ResourceMember.status.in_(approved_values),
                Namespace.is_active.is_(True),
            )
            .all()
        )
        granted_namespace_ids = {
            grant.entity_id
            for grants in grants_by_plugin_id.values()
            for grant in grants
            if grant.entity_type == "namespace"
        }
        namespace_names_by_id: dict[str, str] = {}
        if granted_namespace_ids:
            namespace_names_by_id = {
                str(row.id): row.name
                for row in db.query(Namespace.id, Namespace.name)
                .filter(
                    Namespace.id.in_(
                        int(namespace_id)
                        for namespace_id in granted_namespace_ids
                        if namespace_id.isdigit()
                    ),
                    Namespace.is_active.is_(True),
                )
                .all()
            }
        return _UserPluginAccessContext(
            namespace_ids={str(row.id) for row in user_namespaces},
            namespace_names=[row.name for row in user_namespaces],
            namespace_names_by_id=namespace_names_by_id,
        )

    def get_plugin_access(
        self, db: Session, *, plugin_id: int, user_id: int
    ) -> PluginAccessResponse:
        plugin = self._owned_plugin(db, plugin_id=plugin_id, user_id=user_id)
        targets = [
            PluginAccessTarget(
                entityType=grant.entity_type,
                entityId=grant.entity_id,
                displayName=grant.entity_display_name,
            )
            for grant in self._plugin_grants(db, plugin.id)
        ]
        return PluginAccessResponse(
            pluginId=plugin.id,
            scope="restricted" if targets else "private",
            targets=targets,
            allowCopy=bool(plugin.allow_copy and targets),
        )

    def _clear_plugin_grants(self, db: Session, *, plugin_id: int) -> None:
        (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(
                    (ResourceType.PLUGIN.value, ResourceType.PLUGIN.name)
                ),
                ResourceMember.resource_id == plugin_id,
            )
            .delete(synchronize_session=False)
        )

    def _apply_pending_personal_access(
        self,
        db: Session,
        *,
        plugin: Plugin,
        owner_user_id: int,
        pending_access: dict,
    ) -> None:
        raw_targets = pending_access.get("targets") or []
        if not isinstance(raw_targets, list) or not raw_targets:
            plugin.allow_copy = False
            return
        targets = self._validated_access_targets(
            db,
            owner_user_id=owner_user_id,
            targets=[
                PluginAccessTarget.model_validate(item)
                for item in raw_targets
                if isinstance(item, dict)
            ],
        )
        self._clear_plugin_grants(db, plugin_id=plugin.id)
        for target in targets:
            db.add(
                ResourceMember.create(
                    resource_type=ResourceType.PLUGIN.value,
                    resource_id=plugin.id,
                    entity_type=target.entityType,
                    entity_id=target.entityId,
                    entity_display_name=target.displayName,
                    status=MemberStatus.APPROVED.value,
                    invited_by_user_id=owner_user_id,
                    reviewed_by_user_id=owner_user_id,
                    reviewed_at=datetime.now(),
                )
            )
        plugin.visibility = "personal"
        plugin.allow_copy = bool(pending_access.get("allowCopy") and targets)

    def update_plugin_access(
        self,
        db: Session,
        *,
        plugin_id: int,
        user_id: int,
        request: PluginAccessUpdateRequest,
    ) -> tuple[PluginAccessResponse, list[tuple[int, int]]]:
        # Keep access validation and grant writes in the same catalog lifecycle.
        plugin = self._owned_plugin(
            db, plugin_id=plugin_id, user_id=user_id, for_update=True
        )
        requested_targets = request.targets if request.scope == "restricted" else []
        targets = self._validated_access_targets(
            db,
            owner_user_id=user_id,
            targets=requested_targets,
        )
        if request.scope == "restricted" and not targets:
            raise HTTPException(
                status_code=422,
                detail="Restricted sharing requires at least one member or department",
            )

        recipient_installs = self._recipient_installations(
            db,
            plugin_id=plugin.id,
            owner_user_id=user_id,
        )
        grants = [
            ResourceMember.create(
                resource_type=ResourceType.PLUGIN.value,
                resource_id=plugin.id,
                entity_type=target.entityType,
                entity_id=target.entityId,
                entity_display_name=target.displayName,
                status=MemberStatus.APPROVED.value,
                invited_by_user_id=user_id,
                reviewed_by_user_id=user_id,
                reviewed_at=datetime.now(),
            )
            for target in targets
        ]
        revoked = [
            (recipient_user_id, installed_id)
            for recipient_user_id, installed_id in recipient_installs
            if not self._can_access_plugin(
                db,
                plugin=plugin,
                user_id=recipient_user_id,
                grants=grants,
            )
        ]
        acquire_plugin_write_locks(db, revoked)
        (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(
                    (ResourceType.PLUGIN.value, ResourceType.PLUGIN.name)
                ),
                ResourceMember.resource_id == plugin.id,
            )
            .delete(synchronize_session=False)
        )
        db.add_all(grants)
        plugin.visibility = "personal"
        plugin.allow_copy = bool(request.allowCopy and targets)
        db.flush()
        self._deactivate_revoked_installations(db, revoked)
        db.commit()
        return (
            self.get_plugin_access(db, plugin_id=plugin.id, user_id=user_id),
            revoked,
        )

    def delete_owned_personal_plugin(
        self,
        db: Session,
        *,
        plugin_id: int,
        user_id: int,
        impact_revision: str,
        revoke_and_delete: bool,
    ) -> list[tuple[int, int]]:
        """Remove an owned personal listing and deactivate every installation."""
        plugin = self._owned_plugin(
            db, plugin_id=plugin_id, user_id=user_id, for_update=True
        )
        from app.services.plugin_publication_service import (
            plugin_publication_service,
        )

        if plugin_publication_service.has_active_request(
            db, source_plugin_id=plugin.id
        ):
            raise HTTPException(
                status_code=409,
                detail="Withdraw the active enterprise publication request first",
            )
        installations, shared_target_count, _, current_revision = (
            self._personal_plugin_delete_snapshot(db, plugin=plugin)
        )
        if impact_revision != current_revision:
            raise HTTPException(
                status_code=409,
                detail="Plugin usage changed; review the deletion impact again",
            )
        affected_users = {
            installation_user_id
            for installation_user_id, _ in installations
            if installation_user_id != user_id
        }
        if (affected_users or shared_target_count) and not revoke_and_delete:
            raise HTTPException(
                status_code=409,
                detail="Plugin is shared or installed by other users",
            )
        acquire_plugin_write_locks(db, installations)
        self._clear_plugin_grants(db, plugin_id=plugin.id)
        self._deactivate_revoked_installations(db, installations)
        plugin.status = "deleted"
        plugin.allow_copy = False
        plugin.featured_rank = 0
        plugin.updated_at = datetime.now()
        db.commit()
        return installations

    def get_personal_plugin_delete_impact(
        self,
        db: Session,
        *,
        plugin_id: int,
        user_id: int,
    ) -> PluginDeleteImpactResponse:
        plugin = self._owned_plugin(db, plugin_id=plugin_id, user_id=user_id)
        installations, shared_target_count, installed_device_count, revision = (
            self._personal_plugin_delete_snapshot(db, plugin=plugin)
        )
        return PluginDeleteImpactResponse(
            pluginId=plugin.id,
            affectedUserCount=len(
                {
                    installation_user_id
                    for installation_user_id, _ in installations
                    if installation_user_id != user_id
                }
            ),
            installedDeviceCount=installed_device_count,
            sharedTargetCount=shared_target_count,
            impactRevision=revision,
        )

    def _personal_plugin_delete_snapshot(
        self,
        db: Session,
        *,
        plugin: Plugin,
    ) -> tuple[list[tuple[int, int]], int, int, str]:
        installations = self._plugin_installations(db, plugin_id=plugin.id)
        installation_ids = [installed_id for _, installed_id in installations]
        device_rows: list[tuple[int, int, str, str]] = []
        if installation_ids:
            device_rows = [
                (row.id, row.installed_kind_id, row.device_id, row.state)
                for row in db.query(PluginDeviceInstallation)
                .filter(
                    PluginDeviceInstallation.installed_kind_id.in_(installation_ids)
                )
                .all()
            ]
        grants = self._plugin_grants(db, plugin.id)
        revision_payload = {
            "pluginUpdatedAt": plugin.updated_at.isoformat(),
            "installations": sorted(installations),
            "devices": sorted(device_rows),
            "grants": sorted(
                (grant.id, grant.entity_type, grant.entity_id, grant.status)
                for grant in grants
            ),
        }
        revision = hashlib.sha256(
            json.dumps(revision_payload, sort_keys=True).encode("utf-8")
        ).hexdigest()
        return installations, len(grants), len(device_rows), revision

    def _deactivate_revoked_installations(
        self,
        db: Session,
        revoked: list[tuple[int, int]],
    ) -> None:
        """Deactivate installations after the caller acquires recipient leases."""
        if not revoked:
            return
        revoked_ids = {installed_id for _, installed_id in revoked}
        rows = (
            db.query(Kind)
            .filter(
                Kind.id.in_(revoked_ids),
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.is_active.is_(True),
            )
            .populate_existing()
            .all()
        )
        for row in rows:
            payload = dict(row.json)
            spec = dict(payload.get("spec", {}))
            spec["enabled"] = False
            spec["installState"] = "uninstalled"
            payload["spec"] = spec
            replace_installed_kind(db, row, payload, is_active=False)

    def plugin_copy_descriptor(
        self, db: Session, *, plugin_id: int, user_id: int
    ) -> PluginCopyResponse:
        plugin = self._published_plugin(db, plugin_id, user_id=user_id)
        if plugin.owner_user_id == user_id:
            raise HTTPException(
                status_code=409,
                detail="Owners already have the source plugin",
            )
        if not plugin.allow_copy:
            raise HTTPException(status_code=403, detail="Plugin copying is not allowed")
        release = self._latest_release(db, plugin)
        if not release:
            raise HTTPException(status_code=404, detail="Plugin release not found")
        download_url, expires_at = plugin_package_storage.presign_download(
            release.storage_key
        )
        return PluginCopyResponse(
            sourcePluginId=plugin.id,
            sourceReleaseId=release.id,
            sourcePluginName=plugin.name,
            sourceDisplayName=plugin.display_name,
            version=release.version,
            sha256=release.sha256,
            downloadUrl=download_url,
            expiresAt=expires_at,
        )

    def _lock_plugin(self, db: Session, plugin_id: int) -> Plugin | None:
        return (
            db.query(Plugin)
            .filter(Plugin.id == plugin_id)
            .with_for_update()
            .populate_existing()
            .first()
        )

    def _owned_plugin(
        self, db: Session, *, plugin_id: int, user_id: int, for_update: bool = False
    ) -> Plugin:
        plugin = (
            self._lock_plugin(db, plugin_id)
            if for_update
            else db.get(Plugin, plugin_id)
        )
        if not plugin or plugin.owner_user_id != user_id:
            raise HTTPException(status_code=404, detail="Owned plugin not found")
        if plugin.status != "published" or plugin.visibility != "personal":
            raise HTTPException(status_code=409, detail="Plugin is not shareable")
        return plugin

    def _plugin_grants(
        self, db: Session, plugin_id: int, *, for_update: bool = False
    ) -> list[ResourceMember]:
        query = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(
                    (ResourceType.PLUGIN.value, ResourceType.PLUGIN.name)
                ),
                ResourceMember.resource_id == plugin_id,
                ResourceMember.status.in_(
                    (MemberStatus.APPROVED.value, MemberStatus.APPROVED.name)
                ),
            )
            .order_by(ResourceMember.entity_type, ResourceMember.entity_display_name)
        )
        return (query.with_for_update() if for_update else query).all()

    def _validated_access_targets(
        self,
        db: Session,
        *,
        owner_user_id: int,
        targets: list[PluginAccessTarget],
    ) -> list[PluginAccessTarget]:
        normalized: list[PluginAccessTarget] = []
        seen: set[tuple[str, str]] = set()
        for target in targets:
            key = (target.entityType, target.entityId)
            if key in seen:
                continue
            seen.add(key)
            if target.entityType == "user":
                if target.entityId == str(owner_user_id):
                    continue
                user = (
                    db.get(User, int(target.entityId))
                    if target.entityId.isdigit()
                    else None
                )
                if not user or not user.is_active:
                    raise HTTPException(
                        status_code=422,
                        detail="Invalid plugin share user",
                    )
                normalized.append(
                    PluginAccessTarget(
                        entityType="user",
                        entityId=str(user.id),
                        displayName=user.user_name,
                    )
                )
                continue
            namespace = (
                db.get(Namespace, int(target.entityId))
                if target.entityId.isdigit()
                else None
            )
            if not namespace or not namespace.is_active:
                raise HTTPException(
                    status_code=422,
                    detail="Invalid plugin share department",
                )
            if not self._can_select_namespace(
                db,
                namespace=namespace,
                user_id=owner_user_id,
            ):
                raise HTTPException(
                    status_code=403,
                    detail="Department is not accessible",
                )
            normalized.append(
                PluginAccessTarget(
                    entityType="namespace",
                    entityId=str(namespace.id),
                    displayName=namespace.display_name or namespace.name,
                )
            )
        return normalized

    def _can_select_namespace(
        self, db: Session, *, namespace: Namespace, user_id: int
    ) -> bool:
        if namespace.owner_user_id == user_id:
            return True
        return (
            db.query(ResourceMember.id)
            .filter(
                ResourceMember.resource_type.in_(("Namespace", "NAMESPACE")),
                ResourceMember.resource_id == namespace.id,
                ResourceMember.entity_type == "user",
                ResourceMember.entity_id == str(user_id),
                ResourceMember.status.in_(
                    (MemberStatus.APPROVED.value, MemberStatus.APPROVED.name)
                ),
            )
            .first()
            is not None
        )

    def _recipient_installations(
        self, db: Session, *, plugin_id: int, owner_user_id: int
    ) -> list[tuple[int, int]]:
        rows = (
            db.query(Kind)
            .filter(
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.user_id != owner_user_id,
                Kind.is_active.is_(True),
            )
            .all()
        )
        return [
            (row.user_id, row.id)
            for row in rows
            if (row.json.get("spec", {}) if isinstance(row.json, dict) else {}).get(
                "pluginId"
            )
            == plugin_id
        ]

    def _plugin_installations(
        self, db: Session, *, plugin_id: int
    ) -> list[tuple[int, int]]:
        rows = (
            db.query(Kind)
            .filter(
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.is_active.is_(True),
            )
            .all()
        )
        return [
            (row.user_id, row.id)
            for row in rows
            if (row.json.get("spec", {}) if isinstance(row.json, dict) else {}).get(
                "pluginId"
            )
            == plugin_id
        ]

    def grant_plugin_visibility(
        self,
        db: Session,
        *,
        plugin_id: int,
        entity_type: str,
        entity_id: str,
    ) -> None:
        plugin = self._lock_plugin(db, plugin_id)
        if not plugin:
            raise HTTPException(status_code=404, detail="Plugin not found")
        approved = MemberStatus.APPROVED.value
        member = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type == ResourceType.PLUGIN.value,
                ResourceMember.resource_id == plugin_id,
                ResourceMember.entity_type == entity_type,
                ResourceMember.entity_id == entity_id,
            )
            .first()
        )
        if member:
            member.status = approved
        else:
            db.add(
                ResourceMember(
                    resource_type=ResourceType.PLUGIN.value,
                    resource_id=plugin_id,
                    entity_type=entity_type,
                    entity_id=entity_id,
                    status=approved,
                )
            )
        db.commit()

    def _load_installed_kinds_by_plugin_id(
        self, db: Session, *, user_id: int
    ) -> dict[int, Kind]:
        rows = (
            db.query(Kind)
            .filter(
                Kind.user_id == user_id,
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
            )
            .all()
        )
        by_plugin_id: dict[int, list[Kind]] = {}
        for row in rows:
            spec = row.json.get("spec", {}) if isinstance(row.json, dict) else {}
            plugin_id = spec.get("pluginId")
            if not isinstance(plugin_id, int):
                source = spec.get("source") or {}
                catalog_item_id = source.get("catalogItemId")
                if isinstance(catalog_item_id, str) and catalog_item_id.isdigit():
                    plugin_id = int(catalog_item_id)
                else:
                    continue
            by_plugin_id.setdefault(plugin_id, []).append(row)
        selected: dict[int, Kind] = {}
        for plugin_id, matches in by_plugin_id.items():
            active = [row for row in matches if row.is_active]
            selected[plugin_id] = active[0] if active else matches[0]
        return selected

    def _load_grants_by_plugin_ids(
        self, db: Session, plugin_ids: list[int]
    ) -> dict[int, list[ResourceMember]]:
        if not plugin_ids:
            return {}
        rows = (
            db.query(ResourceMember)
            .filter(
                ResourceMember.resource_type.in_(
                    (ResourceType.PLUGIN.value, ResourceType.PLUGIN.name)
                ),
                ResourceMember.resource_id.in_(plugin_ids),
                ResourceMember.status.in_(
                    (MemberStatus.APPROVED.value, MemberStatus.APPROVED.name)
                ),
            )
            .order_by(ResourceMember.entity_type, ResourceMember.entity_display_name)
            .all()
        )
        grouped: dict[int, list[ResourceMember]] = {}
        for row in rows:
            grouped.setdefault(row.resource_id, []).append(row)
        return grouped

    def _find_installed(self, db, *, user_id, plugin_id):
        return self._load_installed_kinds_by_plugin_id(db, user_id=user_id).get(
            plugin_id
        )

    def _find_installation_for_plugin(
        self, db: Session, *, user_id: int, plugin: Plugin
    ) -> Kind | None:
        existing = self._find_installed(db, user_id=user_id, plugin_id=plugin.id)
        if existing is not None:
            return existing
        # Reuse inactive canonical installs after a catalog rebuild as well.
        return self._find_installed_kind_by_name(
            db,
            user_id=user_id,
            kind_name=self._kind_name(plugin.catalog_namespace, plugin.slug),
        )

    def _find_installed_kind_by_name(
        self, db: Session, *, user_id: int, kind_name: str
    ) -> Kind | None:
        return (
            db.query(Kind)
            .filter(
                Kind.user_id == user_id,
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.name == kind_name,
            )
            .order_by(Kind.is_active.desc(), Kind.id.asc())
            .populate_existing()
            .first()
        )

    def _published_plugin_by_key(
        self,
        db: Session,
        *,
        user_id: int,
        plugin_key: str,
        marketplace: str,
    ) -> Plugin | None:
        normalized = plugin_key.strip()
        if not normalized:
            return None
        candidates = (
            db.query(Plugin)
            .filter(
                Plugin.status == "published",
                Plugin.visibility.in_(["personal", "workspace", "public"]),
                or_(Plugin.name == normalized, Plugin.slug == normalized),
            )
            .order_by(Plugin.id.desc())
            .all()
        )
        normalized_marketplace = marketplace.strip().lower()
        for plugin in candidates:
            if (
                normalized_marketplace
                and marketplace_name_for_visibility(plugin.visibility)
                != normalized_marketplace
            ):
                continue
            if self._can_access_plugin(db, plugin=plugin, user_id=user_id):
                return plugin
        return None

    def _matching_published_plugin(
        self,
        db: Session,
        *,
        user_id: int,
        plugin_key: str,
        plugin_id: Any,
        marketplace: str,
    ) -> Plugin | None:
        plugin = db.get(Plugin, plugin_id) if isinstance(plugin_id, int) else None
        normalized_key = plugin_key.strip().lower()
        if plugin and normalized_key in {
            plugin.name.lower(),
            (plugin.slug or "").lower(),
        }:
            if (
                plugin.status == "published"
                and plugin.visibility in {"personal", "workspace", "public"}
                and self._can_access_plugin(db, plugin=plugin, user_id=user_id)
            ):
                return plugin
            return None
        return self._published_plugin_by_key(
            db,
            user_id=user_id,
            plugin_key=plugin_key,
            marketplace=marketplace,
        )

    def _installed_kind_catalog_score(
        self, db: Session, row: Kind
    ) -> tuple[int, int, int]:
        payload = row.json if isinstance(row.json, dict) else {}
        spec = payload.get("spec") if isinstance(payload.get("spec"), dict) else {}
        source = spec.get("source") if isinstance(spec.get("source"), dict) else {}
        plugin_key = str(source.get("pluginKey") or "").strip().lower()
        plugin_id = spec.get("pluginId")
        release_id = spec.get("releaseId")
        plugin = db.get(Plugin, plugin_id) if plugin_id else None
        release = db.get(PluginRelease, release_id) if release_id else None
        key_ok = bool(
            plugin
            and plugin_key
            and plugin_key in {plugin.name.lower(), (plugin.slug or "").lower()}
        )
        release_ok = bool(release and plugin and release.plugin_id == plugin.id)
        return (1 if key_ok else 0, 1 if release_ok else 0, row.id)

    def _reconcile_installed_kind_catalog_ref(
        self,
        db: Session,
        *,
        row: Kind,
        user_id: int,
        plugin_key: str,
        dry_run: bool = False,
    ) -> bool:
        payload = row.json if isinstance(row.json, dict) else {}
        spec = payload.get("spec") if isinstance(payload.get("spec"), dict) else {}
        source = spec.get("source") if isinstance(spec.get("source"), dict) else {}
        if source.get("type") != "marketplace":
            return False
        plugin_id = spec.get("pluginId")
        release_id = spec.get("releaseId")
        plugin = db.get(Plugin, plugin_id) if plugin_id else None
        release = db.get(PluginRelease, release_id) if release_id else None
        matched = self._matching_published_plugin(
            db,
            user_id=user_id,
            plugin_key=plugin_key,
            plugin_id=plugin_id,
            marketplace=str(source.get("marketplace") or ""),
        )
        key_mismatch = bool(
            plugin
            and plugin_key.lower()
            not in {plugin.name.lower(), (plugin.slug or "").lower()}
        )
        release_missing = bool(release_id and release is None)
        plugin_missing = bool(plugin_id and plugin is None)
        release_wrong = bool(
            matched and release is not None and release.plugin_id != matched.id
        )
        needs_repair = (
            key_mismatch or release_missing or plugin_missing or release_wrong
        )
        if matched:
            target_release = self._latest_release(db, matched)
            if (
                release
                and release.plugin_id == matched.id
                and release.status == "ready"
                and release.scan_status == "passed"
            ):
                target_release = release
            confirmation = (spec.get("sourcePayload") or {}).get("confirmedRelease")
            if confirmation is not None and (
                target_release is None
                or confirmation
                != {
                    "version": target_release.version,
                    "sha256": target_release.sha256,
                }
            ):
                target_release = None
            if (
                confirmation is None
                and target_release is not None
                and self._is_connection_release(target_release)
            ):
                target_release = None
            if not target_release:
                if dry_run:
                    return True
                self._deactivate_orphaned_catalog_install(db, row)
                self._clear_device_installations(db, installed_kind_id=row.id)
                return True
            expected_marketplace = marketplace_name_for_visibility(matched.visibility)
            if (
                not needs_repair
                and plugin_id == matched.id
                and release_id == target_release.id
                and str(source.get("catalogItemId") or "") == str(matched.id)
                and str(source.get("marketplace") or "") == expected_marketplace
            ):
                # Repair only the current package's auth snapshot. Do not change
                # release selection, user preferences, or device update state.
                if (
                    spec.get("version") != target_release.version
                    or (spec.get("packageRef") or {}).get("checksum")
                    != f"sha256:{target_release.sha256}"
                ):
                    return False
                components = components_with_manifest_account_auth(
                    spec.get("components") or {}, target_release.manifest_json or {}
                )
                if components == (spec.get("components") or {}):
                    return False
                if dry_run:
                    return True
                replacement = deepcopy(payload)
                replacement["spec"]["components"] = components
                replace_installed_kind(db, row, replacement)
                return True
            if dry_run:
                return True
            self._apply_catalog_ref_to_installed_kind(
                db, row, plugin=matched, release=target_release
            )
            self._reset_failed_device_installations(
                db, installed_kind_id=row.id, release_id=target_release.id
            )
            return True
        if not (needs_repair or plugin_id or release_id or source.get("catalogItemId")):
            return False
        if dry_run:
            return True
        # No accessible package can satisfy this cloud install. Deactivate the
        # orphan so full desired-state sync stops recreating it on every device.
        self._deactivate_orphaned_catalog_install(db, row)
        self._clear_device_installations(db, installed_kind_id=row.id)
        return True

    def _apply_catalog_ref_to_installed_kind(
        self, db: Session, row: Kind, *, plugin: Plugin, release: PluginRelease
    ) -> None:
        payload = dict(row.json) if isinstance(row.json, dict) else {}
        spec = dict(payload.get("spec") or {})
        source = dict(spec.get("source") or {})
        source.update(
            {
                "type": "marketplace",
                "providerKey": "wegent-market",
                "pluginKey": plugin.name,
                "catalogItemId": str(plugin.id),
                "marketplace": marketplace_name_for_visibility(plugin.visibility),
            }
        )
        package_ref = {
            "storageKey": release.storage_key,
            "checksum": f"sha256:{release.sha256}",
            "sizeBytes": release.size_bytes,
        }
        source_payload = dict(spec.get("sourcePayload") or {})
        source_payload["releaseId"] = release.id
        spec.update(
            {
                "source": source,
                "origin": spec.get("origin") or "market",
                "pluginId": plugin.id,
                "releaseId": release.id,
                "desiredVersion": release.version,
                "version": release.version,
                "displayName": plugin.display_name or spec.get("displayName"),
                "description": plugin.summary
                or plugin.description_md
                or spec.get("description"),
                "sourceProvider": self._source_provider(plugin),
                "sourceLabel": self._source_label(plugin),
                "visibility": plugin.visibility,
                "installState": "installed",
                "manifest": release.manifest_json or spec.get("manifest"),
                "interface": release.interface_json or spec.get("interface"),
                "components": components_with_manifest_account_auth(
                    (release.scan_report_json or {}).get("components")
                    or spec.get("components")
                    or {},
                    release.manifest_json or {},
                ),
                "packageRef": package_ref,
                "sourcePayload": source_payload,
            }
        )
        payload["spec"] = spec
        metadata = dict(payload.get("metadata") or {})
        metadata["name"] = self._kind_name(
            plugin.catalog_namespace, plugin.slug or plugin.name
        )
        payload["metadata"] = metadata
        replace_installed_kind(db, row, payload, name=metadata["name"])

    def _detached_catalog_payload(self, row: Kind) -> dict:
        payload = dict(row.json) if isinstance(row.json, dict) else {}
        spec = dict(payload.get("spec") or {})
        source = dict(spec.get("source") or {})
        source.pop("catalogItemId", None)
        spec.update(
            {
                "source": source,
                "pluginId": None,
                "releaseId": None,
                "packageRef": None,
                "installState": "installed",
            }
        )
        source_payload = dict(spec.get("sourcePayload") or {})
        source_payload.pop("releaseId", None)
        spec["sourcePayload"] = source_payload
        payload["spec"] = spec
        return payload

    def _deactivate_orphaned_catalog_install(self, db: Session, row: Kind) -> None:
        payload = self._detached_catalog_payload(row)
        spec = dict(payload.get("spec") or {})
        spec["enabled"] = False
        spec["installState"] = "uninstalled"
        payload["spec"] = spec
        replace_installed_kind(db, row, payload, is_active=False)

    def _deactivate_duplicate_installed_kind(self, db: Session, row: Kind) -> bool:
        payload = dict(row.json) if isinstance(row.json, dict) else {}
        spec = dict(payload.get("spec") or {})
        if not row.is_active and spec.get("installState") == "uninstalled":
            return False
        spec["enabled"] = False
        spec["installState"] = "uninstalled"
        payload["spec"] = spec
        replace_installed_kind(db, row, payload, is_active=False)
        self._clear_device_installations(db, installed_kind_id=row.id)
        return True

    def _clear_device_installations(
        self, db: Session, *, installed_kind_id: int
    ) -> None:
        (
            db.query(PluginDeviceInstallation)
            .filter(PluginDeviceInstallation.installed_kind_id == installed_kind_id)
            .delete(synchronize_session=False)
        )

    def _reset_failed_device_installations(
        self, db: Session, *, installed_kind_id: int, release_id: int
    ) -> None:
        rows = (
            db.query(PluginDeviceInstallation)
            .filter(
                PluginDeviceInstallation.installed_kind_id == installed_kind_id,
                PluginDeviceInstallation.state == "failed",
            )
            .all()
        )
        for row in rows:
            row.state = "pending"
            row.desired_release_id = release_id
            row.error_code = ""
            row.error_message = ""
            row.attempt_count = 0

    def _owned_install(self, db, *, user_id, installed_id):
        row = (
            db.query(Kind)
            .filter(
                Kind.id == installed_id,
                Kind.user_id == user_id,
                Kind.kind == "InstalledPlugin",
                Kind.namespace == "default",
                Kind.is_active,
            )
            .first()
        )
        if not row:
            raise HTTPException(status_code=404, detail="Installed plugin not found")
        return row

    def _owned_submission(
        self,
        db: Session,
        user_id: int,
        submission_id: int,
        *,
        for_update: bool = False,
    ) -> PluginSubmission:
        query = db.query(PluginSubmission).filter(PluginSubmission.id == submission_id)
        if for_update:
            query = query.with_for_update()
        row = query.first()
        if not row or row.submitter_user_id != user_id:
            raise HTTPException(status_code=404, detail="Submission not found")
        return row

    def _validate_uploaded_package(self, release, package):
        if len(package) != release.size_bytes:
            raise HTTPException(
                status_code=422, detail="Uploaded package size mismatch"
            )
        actual = hashlib.sha256(package).hexdigest()
        if actual != release.sha256:
            raise HTTPException(
                status_code=422, detail="Uploaded package checksum mismatch"
            )

    def _scan_package(self, package: bytes) -> dict:
        """Reject unsafe archives and report executable capabilities for review."""
        try:
            return scan_plugin_package(package)
        except PluginPackageScanError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc

    def _staging_storage_key(self, release_id: int, digest: str) -> str:
        return f"plugins/staging/{release_id}/{digest}.zip"

    def _storage_key(self, plugin_id, release_id, digest):
        return f"plugins/{plugin_id}/{release_id}/{digest}.zip"

    def _component_states(self, components):
        states = {}
        for key, prefix in (
            ("skills", "skill"),
            ("commands", "command"),
            ("agents", "agent"),
            ("hooks", "hook"),
            ("mcps", "mcp"),
            ("lsps", "lsp"),
            ("monitors", "monitor"),
            ("bins", "bin"),
        ):
            for item in components.get(key, []):
                name = item.get("name") if isinstance(item, dict) else None
                if name:
                    states[f"{prefix}:{name}"] = True
        return states

    def _release_item(self, release):
        return PluginReleaseItem(
            id=release.id,
            pluginId=release.plugin_id,
            version=release.version,
            releaseNotes=release.release_notes,
            checksum=f"sha256:{release.sha256}",
            sizeBytes=release.size_bytes,
            publishedAt=unset_datetime(release.published_at),
        )

    def _submission_item(self, submission):
        return PluginSubmissionItem(
            id=submission.id,
            pluginId=submission.plugin_id,
            releaseId=submission.release_id,
            purpose=submission.purpose,
            status=submission.status,
            reviewNote=submission.review_note,
            submittedAt=submission.submitted_at,
            reviewedAt=unset_datetime(submission.reviewed_at),
        )

    def _upstream_item(self, upstream):
        return PluginUpstreamItem(
            id=upstream.id,
            pluginId=upstream.plugin_id,
            provider=upstream.provider,
            marketplaceName=upstream.marketplace_name,
            remotePluginId=upstream.remote_plugin_id,
            upstreamUrl=upstream.upstream_url,
            licenseInfo=upstream.license_info,
            syncEnabled=upstream.sync_enabled,
            syncPolicy=upstream.sync_policy,
            lastSeenVersion=unset_str(upstream.last_seen_version),
            lastCheckedAt=unset_datetime(upstream.last_checked_at),
            lastSyncedAt=unset_datetime(upstream.last_synced_at),
            lastError=unset_str(upstream.last_error),
        )

    def _source_provider(self, plugin):
        if plugin.source_provider == "codex":
            return "codex"
        if plugin.source_type == "submission":
            return "user"
        return "wegent"

    def _source_label(self, plugin):
        if plugin.source_provider == "codex":
            return "Codex 官方 · Wework 镜像"
        if plugin.visibility == "personal":
            return "个人插件"
        if plugin.source_type == "submission":
            return "社区插件"
        return "Wegent 官方"

    def _matches_source(self, plugin, source):
        normalized = source.strip().lower()
        return normalized in {
            plugin.source_provider.lower(),
            plugin.source_type.lower(),
            "featured" if is_featured_rank(plugin.featured_rank) else "",
        }

    def _search_text(self, plugin):
        keywords = " ".join(str(item) for item in (plugin.keywords_json or []))
        return (
            f"{plugin.name} {plugin.display_name} {plugin.summary} {keywords}".lower()
        )

    def _validate_slug(self, value):
        if not SLUG_PATTERN.fullmatch(value):
            raise HTTPException(status_code=422, detail="Invalid plugin slug")

    def validate_official_slug(self, slug: str, manifest_name: str) -> None:
        """Validate an official identity before either staging or publication."""
        self._validate_slug(slug)
        if manifest_name != slug:
            raise HTTPException(
                status_code=422,
                detail="Official plugin slug must match the manifest name",
            )

    @staticmethod
    def validate_official_version_order(version: str, latest_version: str) -> None:
        """Apply the same version ordering to a catalog and a prepared batch."""
        if Version(version) < Version(latest_version):
            raise HTTPException(
                status_code=409,
                detail="Official plugin version must not be older than latest",
            )

    @staticmethod
    def validate_release_content(sha256: str, existing_sha256: str) -> None:
        """Keep an already-declared release version immutable."""
        if sha256 != existing_sha256:
            raise HTTPException(
                status_code=409,
                detail="Plugin version already exists with different content",
            )

    def _validate_version(self, value):
        if not SEMVER_PATTERN.fullmatch(value):
            raise HTTPException(status_code=422, detail="Plugin version must be SemVer")

    def _kind_name(self, catalog_namespace, slug):
        return installed_plugin_kind_name(catalog_namespace, slug)

    def _kind_to_installed(self, row):
        payload = dict(row.json)
        metadata = dict(payload.get("metadata", {}))
        labels = dict(metadata.get("labels", {}))
        labels["id"] = str(row.id)
        metadata["labels"] = labels
        payload["metadata"] = metadata
        return InstalledPlugin.model_validate(payload)


plugin_marketplace_service = PluginMarketplaceService(
    release_notifier=notify_plugin_release_available
)
